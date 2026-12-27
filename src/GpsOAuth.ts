/**
 * Google Play Services OAuth: the login protocol Android devices use.
 *
 * This is a port of the parts of the Python `gpsoauth` library that gkeepapi
 * depends on. Most users never touch it directly, `KeepAuth` drives it. It is
 * exported because {@link GpsOAuth} `exchangeToken` is how a master token is
 * obtained in the first place.
 */
import { Context, Effect, Layer, Redacted, Result } from "effect"
import { WebCrypto } from "effect/crypto"
import { Base64, Base64Url, type EncodingError } from "effect/encoding"
import { type HttpClientError, HttpClient, HttpClientRequest } from "effect/http"
import { LoginError } from "./Errors.ts"

/** The endpoint every request goes to. */
export const AUTH_URL = "https://android.clients.google.com/auth"

/** The user agent Google Play Services sends. */
export const USER_AGENT = "GoogleAuth/1.4"

/** The signature of the Google Play Services client certificate. */
export const DEFAULT_CLIENT_SIG = "38918a453d07199354f8b19af05ec6562ced5788"

const GOOGLE_PLAY_SERVICES_VERSION = 240913000

/**
 * The public key passwords are encrypted with. It is distributed with Google
 * Play Services; this one is from version 7.3.29.
 */
export const B64_KEY_7_3_29 = "AAAAgMom/1a/v0lblO2Ubrt60J2gcuXSljGFQXgcyZWveWLEwo6prwgi3" +
  "iJIZdodyhKZQrNWp5nKJ3srRXcUW+F1BD3baEVGcmEgqaLZUNBjm057pK" +
  "RI16kB0YppeGx5qIQ5QjKzsR8ETQbKLNWgRY0QRNVz34kMJR3P/LgHax/" +
  "6rmf5AAAAAwEAAQ=="

/** An RSA public key, as big-endian byte strings. */
export interface AndroidKey {
  readonly modulus: Uint8Array
  readonly exponent: Uint8Array
}

/** The fields of a response from the auth endpoint. */
export type AuthResponse = Readonly<Record<string, string>>

/** Settings that describe the simulated device. The defaults match gpsoauth's. */
export interface DeviceOptions {
  readonly deviceCountry?: string | undefined
  readonly operatorCountry?: string | undefined
  readonly lang?: string | undefined
  readonly sdkVersion?: number | undefined
}

export interface MasterLoginOptions extends DeviceOptions {
  readonly email: string
  readonly password: Redacted.Redacted<string>
  readonly androidId: string
  readonly service?: string | undefined
  readonly clientSig?: string | undefined
}

export interface ExchangeTokenOptions extends DeviceOptions {
  readonly email: string
  /** The `oauth_token` cookie of a finished embedded sign-in. */
  readonly token: Redacted.Redacted<string>
  readonly androidId: string
  readonly service?: string | undefined
  readonly clientSig?: string | undefined
}

export interface OAuthOptions extends DeviceOptions {
  readonly email: string
  readonly masterToken: Redacted.Redacted<string>
  readonly androidId: string
  /** The scopes to request, for example `oauth2:https://www.googleapis.com/auth/memento`. */
  readonly service: string
  /** The package name of the app to act as. */
  readonly app: string
  /** The signature of that app's certificate. */
  readonly clientSig: string
}

const readUint32 = (bytes: Uint8Array, offset: number): number =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset)

/** Extracts a key from the base64 form Google distributes it in. */
export const keyFromB64 = (b64Key: string): Result.Result<AndroidKey, EncodingError.EncodingError> =>
  Result.map(Base64.decode(b64Key), (bytes) => {
    const modulusLength = readUint32(bytes, 0)
    const modulus = bytes.slice(4, 4 + modulusLength)
    const exponentLength = readUint32(bytes, 4 + modulusLength)
    const exponent = bytes.slice(8 + modulusLength, 8 + modulusLength + exponentLength)
    return { modulus, exponent }
  })

/** The key gpsoauth logs in with. */
export const ANDROID_KEY_7_3_29: AndroidKey = Result.getOrThrow(keyFromB64(B64_KEY_7_3_29))

const concat = (...parts: ReadonlyArray<Uint8Array>): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(parts.reduce((length, part) => length + part.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

/** Serializes a key the way its fingerprint is computed over. */
export const keyToStruct = (key: AndroidKey): Uint8Array<ArrayBuffer> =>
  concat(Uint8Array.of(0x00, 0x00, 0x00, 0x80), key.modulus, Uint8Array.of(0x00, 0x00, 0x00, 0x03), key.exponent)

/** Parses the `key=value` lines of an auth response. */
export const parseAuthResponse = (text: string): AuthResponse => {
  const data: Record<string, string> = {}
  for (const line of text.split("\n")) {
    if (line === "") {
      continue
    }
    const separator = line.indexOf("=")
    if (separator === -1) {
      data[line] = ""
    } else {
      data[line.slice(0, separator)] = line.slice(separator + 1)
    }
  }
  return data
}

/**
 * Builds the `EncryptedPasswd` field of a master login: a version byte, the
 * first four bytes of the key's SHA-1 fingerprint, then the email and password
 * encrypted with RSA-OAEP. The result differs on each call, as the encryption
 * is randomized.
 */
export const constructSignature = Effect.fnUntraced(function*(
  email: string,
  password: Redacted.Redacted<string>,
  key: AndroidKey = ANDROID_KEY_7_3_29
) {
  const crypto = yield* WebCrypto.WebCrypto
  return yield* Effect.tryPromise({
    try: async () => {
      const fingerprint = new Uint8Array(await crypto.subtle.digest("SHA-1", keyToStruct(key)))
      const publicKey = await crypto.subtle.importKey(
        "jwk",
        { kty: "RSA", n: Base64Url.encode(key.modulus), e: Base64Url.encode(key.exponent) },
        { name: "RSA-OAEP", hash: "SHA-1" },
        false,
        ["encrypt"]
      )
      const login = new TextEncoder().encode(`${email}\u0000${Redacted.value(password)}`)
      const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: "RSA-OAEP" }, publicKey, login))
      return Base64Url.encodePadded(concat(Uint8Array.of(0x00), fingerprint.slice(0, 4), encrypted))
    },
    catch: () =>
      new LoginError({
        message: "Could not encrypt the password",
        detail: "The email and password together are probably too long for the key"
      })
  })
})

type FormData = Record<string, string>

const deviceFields = (options: DeviceOptions) => ({
  device_country: options.deviceCountry ?? "us",
  operatorCountry: options.operatorCountry ?? "us",
  lang: options.lang ?? "en",
  sdk_version: String(options.sdkVersion ?? 17),
  google_play_services_version: String(GOOGLE_PLAY_SERVICES_VERSION)
})

/** The form fields `performMasterLogin` posts. */
export const buildMasterLoginData = Effect.fnUntraced(function*(options: MasterLoginOptions) {
  const clientSig = options.clientSig ?? DEFAULT_CLIENT_SIG
  const data: FormData = {
    accountType: "HOSTED_OR_GOOGLE",
    Email: options.email,
    has_permission: "1",
    add_account: "1",
    EncryptedPasswd: yield* constructSignature(options.email, options.password),
    service: options.service ?? "ac2dm",
    source: "android",
    androidId: options.androidId,
    ...deviceFields(options),
    client_sig: clientSig,
    callerSig: clientSig,
    droidguard_results: "dummy123"
  }
  return data
})

/** The form fields `exchangeToken` posts. */
export const buildExchangeTokenData = (options: ExchangeTokenOptions): FormData => {
  const clientSig = options.clientSig ?? DEFAULT_CLIENT_SIG
  return {
    accountType: "HOSTED_OR_GOOGLE",
    Email: options.email,
    has_permission: "1",
    add_account: "1",
    ACCESS_TOKEN: "1",
    Token: Redacted.value(options.token),
    service: options.service ?? "ac2dm",
    source: "android",
    androidId: options.androidId,
    ...deviceFields(options),
    client_sig: clientSig,
    callerSig: clientSig,
    droidguard_results: "dummy123"
  }
}

/** The form fields `performOAuth` posts. */
export const buildOAuthData = (options: OAuthOptions): FormData => ({
  accountType: "HOSTED_OR_GOOGLE",
  Email: options.email,
  has_permission: "1",
  EncryptedPasswd: Redacted.value(options.masterToken),
  service: options.service,
  source: "android",
  androidId: options.androidId,
  app: options.app,
  client_sig: options.clientSig,
  ...deviceFields(options)
})

/**
 * The low level Google Play Services OAuth client.
 *
 * Every method resolves with the fields of the response, whatever they are:
 * a failed login is a successful request whose response has an `Error` field.
 */
export class GpsOAuth extends Context.Service<GpsOAuth, {
  /**
   * Perform a master login, which is what Android does when you first add a
   * Google account. The response carries the master token as `Token`.
   *
   * Google rejects this for most accounts nowadays. Prefer `exchangeToken`.
   */
  performMasterLogin(
    options: MasterLoginOptions
  ): Effect.Effect<AuthResponse, HttpClientError.HttpClientError | LoginError>
  /**
   * Exchanges a web `oauth_token` for a master token, returned as `Token`.
   */
  exchangeToken(options: ExchangeTokenOptions): Effect.Effect<AuthResponse, HttpClientError.HttpClientError>
  /**
   * Use a master token to get an OAuth token for a specific Google service,
   * returned as `Auth`.
   */
  performOAuth(options: OAuthOptions): Effect.Effect<AuthResponse, HttpClientError.HttpClientError>
}>()("gkeepapi-effect/GpsOAuth") {
  static readonly layer: Layer.Layer<GpsOAuth, never, HttpClient.HttpClient> = Layer.effect(
    GpsOAuth,
    Effect.gen(function*() {
      const client = yield* HttpClient.HttpClient

      const performAuthRequest = (data: FormData) =>
        HttpClientRequest.post(AUTH_URL).pipe(
          HttpClientRequest.setHeaders({
            "Accept-Encoding": "identity",
            "User-Agent": USER_AGENT
          }),
          HttpClientRequest.bodyUrlParams(data),
          client.execute,
          Effect.flatMap((response) => response.text),
          Effect.map(parseAuthResponse),
          // Keep tracing headers out of requests that imitate an Android device.
          Effect.provideService(HttpClient.TracerPropagationEnabled, false)
        )

      return GpsOAuth.of({
        performMasterLogin: Effect.fn("GpsOAuth.performMasterLogin")(function*(options) {
          return yield* performAuthRequest(yield* buildMasterLoginData(options))
        }),
        exchangeToken: Effect.fn("GpsOAuth.exchangeToken")(function*(options) {
          return yield* performAuthRequest(buildExchangeTokenData(options))
        }),
        performOAuth: Effect.fn("GpsOAuth.performOAuth")(function*(options) {
          return yield* performAuthRequest(buildOAuthData(options))
        })
      })
    })
  )
}
