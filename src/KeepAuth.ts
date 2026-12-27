/**
 * Authentication token management, a port of gkeepapi's `APIAuth`.
 *
 * A master token identifies the account. It is exchanged for a short-lived
 * OAuth token, which is what the API requests carry and what gets refreshed
 * when it expires.
 */
import { type Config, Context, Effect, Layer, Redacted, Ref } from "effect"
import { WebCrypto } from "effect/crypto"
import { Hex } from "effect/encoding"
import type { HttpClient, HttpClientError } from "effect/http"
import { type AuthError, BrowserLoginRequiredError, LoginError } from "./Errors.ts"
import { DEFAULT_CLIENT_SIG, GpsOAuth } from "./GpsOAuth.ts"

/** The scopes Keep needs: notes and reminders. */
export const OAUTH_SCOPES =
  "oauth2:https://www.googleapis.com/auth/memento https://www.googleapis.com/auth/reminders"

/** The Android app this client presents itself as. */
export const KEEP_APP = "com.google.android.keep"

/** Options for authenticating with a master token. */
export interface Options {
  /** The account to use. */
  readonly email: string
  /** The account master token. It has full access to the account, so guard it. */
  readonly masterToken: Redacted.Redacted<string>
  /**
   * An identifier for this client. Defaults to an id derived from the email,
   * so it is stable across runs. gkeepapi uses the MAC address of the machine
   * instead; pass that here to keep presenting the same device.
   */
  readonly deviceId?: string | undefined
  /** The scopes to request. Defaults to {@link OAUTH_SCOPES}. */
  readonly scopes?: string | undefined
}

/** Options for authenticating with the account password. */
export interface LoginOptions {
  /** The account to use. */
  readonly email: string
  /** The account password, or an app password. */
  readonly password: Redacted.Redacted<string>
  /** See {@link Options.deviceId}. */
  readonly deviceId?: string | undefined
  /** The scopes to request. Defaults to {@link OAUTH_SCOPES}. */
  readonly scopes?: string | undefined
}

/** Options for {@link KeepAuth.exchangeToken}. */
export interface ExchangeOptions {
  /** The account email. */
  readonly email: string
  /** The `oauth_token` cookie of a browser login at accounts.google.com/EmbeddedSetup. */
  readonly oauthToken: Redacted.Redacted<string>
  /** An Android device id. Defaults to the same one the layers use for this email. */
  readonly deviceId?: string | undefined
}

/**
 * A stable 16 hex digit id, the shape of an Android device id. It is derived
 * from the email, so an account presents the same device on every run.
 */
export const defaultDeviceId = Effect.fnUntraced(function*(email: string) {
  const crypto = yield* WebCrypto.WebCrypto
  const digest = yield* Effect.promise(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(email)))
  return Hex.encode(new Uint8Array(digest)).slice(0, 16)
})

export class KeepAuth extends Context.Service<KeepAuth, {
  /** The account email. */
  readonly email: string
  /** The device id presented to Google. */
  readonly deviceId: string
  /** The account master token. Store it to authenticate again later. */
  readonly masterToken: Redacted.Redacted<string>
  /** The current OAuth token. */
  readonly authToken: Effect.Effect<Redacted.Redacted<string>>
  /** Requests a new OAuth token and makes it the current one. */
  readonly refresh: Effect.Effect<Redacted.Redacted<string>, LoginError | HttpClientError.HttpClientError>
}>()("gkeepapi-effect/KeepAuth") {
  /**
   * Authenticates with a master token: requests the first OAuth token, and
   * fails with a `LoginError` if Google does not accept the master token.
   */
  static readonly make = Effect.fn("KeepAuth.make")(function*(options: Options) {
    const gpsoauth = yield* GpsOAuth
    const deviceId = options.deviceId ?? (yield* defaultDeviceId(options.email))
    const token = yield* Ref.make(Redacted.make(""))

    // Obtain an OAuth token with the necessary scopes by pretending to be the
    // Keep Android client.
    const refresh = gpsoauth.performOAuth({
      email: options.email,
      masterToken: options.masterToken,
      androidId: deviceId,
      service: options.scopes ?? OAUTH_SCOPES,
      app: KEEP_APP,
      clientSig: DEFAULT_CLIENT_SIG
    }).pipe(
      Effect.flatMap((response) =>
        response["Auth"] === undefined
          ? Effect.fail(new LoginError({ message: response["Error"] ?? "No auth token was returned" }))
          : Effect.succeed(Redacted.make(response["Auth"]))
      ),
      Effect.tap((auth) => Ref.set(token, auth)),
      Effect.withSpan("KeepAuth.refresh")
    )

    yield* refresh

    return KeepAuth.of({
      email: options.email,
      deviceId,
      masterToken: options.masterToken,
      authToken: Ref.get(token),
      refresh
    })
  })

  /**
   * Authenticates with the account password: performs a master login to
   * obtain a master token, then continues as {@link KeepAuth.make} does.
   *
   * gkeepapi deprecated this flow, and Google rejects it for most accounts.
   * Prefer obtaining a master token once and using that.
   */
  static readonly makeLogin = Effect.fn("KeepAuth.makeLogin")(function*(options: LoginOptions) {
    const gpsoauth = yield* GpsOAuth
    const deviceId = options.deviceId ?? (yield* defaultDeviceId(options.email))

    const response = yield* gpsoauth.performMasterLogin({
      email: options.email,
      password: options.password,
      androidId: deviceId
    })

    // Bail if browser login is required.
    if (response["Error"] === "NeedsBrowser") {
      return yield* new BrowserLoginRequiredError(response["Url"] === undefined ? {} : { url: response["Url"] })
    }

    // Bail if no token was returned.
    if (response["Token"] === undefined) {
      return yield* new LoginError({
        message: response["Error"] ?? "No master token was returned",
        ...(response["ErrorDetail"] === undefined ? {} : { detail: response["ErrorDetail"] })
      })
    }

    return yield* KeepAuth.make({
      email: options.email,
      masterToken: Redacted.make(response["Token"]),
      deviceId,
      scopes: options.scopes
    })
  })

  /**
   * Exchanges the token of a browser login for a master token. This is the
   * way to get a master token for an account: it is done once, and the master
   * token is stored and used from then on.
   */
  static readonly exchangeToken = Effect.fn("KeepAuth.exchangeToken")(function*(options: ExchangeOptions) {
    const gpsoauth = yield* GpsOAuth
    const response = yield* gpsoauth.exchangeToken({
      email: options.email,
      token: options.oauthToken,
      androidId: options.deviceId ?? (yield* defaultDeviceId(options.email))
    })

    if (response["Token"] === undefined) {
      return yield* new LoginError({
        message: response["Error"] ?? "No master token was returned",
        ...(response["ErrorDetail"] === undefined ? {} : { detail: response["ErrorDetail"] })
      })
    }
    return Redacted.make(response["Token"])
  })

  /** Like {@link KeepAuth.layer}, but with the `GpsOAuth` service left to provide. */
  static readonly layerNoDeps = (
    options: Options
  ): Layer.Layer<KeepAuth, LoginError | HttpClientError.HttpClientError, GpsOAuth> =>
    Layer.effect(KeepAuth, KeepAuth.make(options))

  /** Authenticates with a master token. */
  static readonly layer = (
    options: Options
  ): Layer.Layer<KeepAuth, LoginError | HttpClientError.HttpClientError, HttpClient.HttpClient> =>
    Layer.provide(KeepAuth.layerNoDeps(options), GpsOAuth.layer)

  /** Authenticates with a master token read from configuration. */
  static readonly layerConfig = (
    options: Config.Config<Options>
  ): Layer.Layer<
    KeepAuth,
    LoginError | HttpClientError.HttpClientError | Config.ConfigError,
    HttpClient.HttpClient
  > => Layer.unwrap(Effect.map(options, KeepAuth.layer))

  /** Like {@link KeepAuth.layerLogin}, but with the `GpsOAuth` service left to provide. */
  static readonly layerLoginNoDeps = (
    options: LoginOptions
  ): Layer.Layer<KeepAuth, AuthError | HttpClientError.HttpClientError, GpsOAuth> =>
    Layer.effect(KeepAuth, KeepAuth.makeLogin(options))

  /**
   * Authenticates with the account password. See {@link KeepAuth.makeLogin}
   * for why a master token is the better choice.
   */
  static readonly layerLogin = (
    options: LoginOptions
  ): Layer.Layer<KeepAuth, AuthError | HttpClientError.HttpClientError, HttpClient.HttpClient> =>
    Layer.provide(KeepAuth.layerLoginNoDeps(options), GpsOAuth.layer)
}
