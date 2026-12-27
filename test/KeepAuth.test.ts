import { assert, describe, it } from "@effect/vitest"
import { ConfigProvider, Config, Effect, Layer, Redacted } from "effect"
import { GpsOAuth, type OAuthOptions } from "../src/GpsOAuth.ts"
import { defaultDeviceId, KeepAuth, OAUTH_SCOPES } from "../src/KeepAuth.ts"
import { mockHttp, textResponse } from "./utils.ts"

const options = { email: "user@example.com", masterToken: Redacted.make("aas_et/master") }

/** A `GpsOAuth` that records the OAuth requests and answers them from `responses`, in order. */
const gpsoauth = (
  responses: ReadonlyArray<Record<string, string>>,
  masterLogin: Record<string, string> = {}
) => {
  const calls: Array<OAuthOptions> = []
  const layer = Layer.succeed(
    GpsOAuth,
    GpsOAuth.of({
      performMasterLogin: () => Effect.succeed(masterLogin),
      exchangeToken: () => Effect.succeed({}),
      performOAuth: (request) =>
        Effect.sync(() => {
          calls.push(request)
          return responses[Math.min(calls.length, responses.length) - 1] ?? {}
        })
    })
  )
  return { calls, layer }
}

describe("KeepAuth", () => {
  it.effect("requests an OAuth token as the Keep Android app", () => {
    const fake = gpsoauth([{ Auth: "first" }, { Auth: "second" }])
    return Effect.gen(function*() {
      const auth = yield* KeepAuth
      assert.strictEqual(Redacted.value(yield* auth.authToken), "first")
      assert.strictEqual(auth.email, "user@example.com")
      assert.strictEqual(Redacted.value(auth.masterToken), "aas_et/master")

      const call = fake.calls[0]!
      assert.strictEqual(call.email, "user@example.com")
      assert.strictEqual(Redacted.value(call.masterToken), "aas_et/master")
      assert.strictEqual(call.service, OAUTH_SCOPES)
      assert.strictEqual(call.app, "com.google.android.keep")
      assert.strictEqual(call.clientSig, "38918a453d07199354f8b19af05ec6562ced5788")
      assert.strictEqual(call.androidId, auth.deviceId)

      assert.strictEqual(Redacted.value(yield* auth.refresh), "second")
      assert.strictEqual(Redacted.value(yield* auth.authToken), "second")
      assert.strictEqual(fake.calls.length, 2)
    }).pipe(Effect.provide(KeepAuth.layerNoDeps(options).pipe(Layer.provide(fake.layer))))
  })

  it.effect("derives a stable device id from the email", () =>
    Effect.gen(function*() {
      const deviceId = (layerOptions: typeof options) =>
        Effect.map(KeepAuth.make(layerOptions), (auth) => auth.deviceId).pipe(
          Effect.provide(gpsoauth([{ Auth: "x" }]).layer)
        )
      const first = yield* deviceId(options)
      const again = yield* deviceId(options)
      const other = yield* deviceId({ ...options, email: "other@example.com" })
      assert.match(first, /^[0-9a-f]{16}$/)
      assert.strictEqual(first, again)
      assert.notStrictEqual(first, other)
    }))

  it.effect("uses the device id and scopes it is given", () => {
    const fake = gpsoauth([{ Auth: "x" }])
    return Effect.gen(function*() {
      const auth = yield* KeepAuth.make({ ...options, deviceId: "aabbccddeeff", scopes: "oauth2:custom" })
      assert.strictEqual(auth.deviceId, "aabbccddeeff")
      assert.strictEqual(fake.calls[0]!.androidId, "aabbccddeeff")
      assert.strictEqual(fake.calls[0]!.service, "oauth2:custom")
    }).pipe(Effect.provide(fake.layer))
  })

  it.effect("fails with the error Google reports", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(KeepAuth.make(options)).pipe(
        Effect.provide(gpsoauth([{ Error: "BadAuthentication" }]).layer)
      )
      assert.strictEqual(error._tag, "LoginError")
      assert.strictEqual(error.message, "BadAuthentication")
    }))

  it.effect("keeps the old token when a refresh fails", () => {
    const fake = gpsoauth([{ Auth: "first" }, { Error: "ServiceUnavailable" }])
    return Effect.gen(function*() {
      const auth = yield* KeepAuth.make(options)
      const error = yield* Effect.flip(auth.refresh)
      assert.strictEqual(error.message, "ServiceUnavailable")
      assert.strictEqual(Redacted.value(yield* auth.authToken), "first")
    }).pipe(Effect.provide(fake.layer))
  })

  it.effect("goes through the HTTP client", () => {
    const http = mockHttp(() => textResponse("Auth=FROMHTTP\n"))
    return Effect.gen(function*() {
      const auth = yield* KeepAuth
      assert.strictEqual(Redacted.value(yield* auth.authToken), "FROMHTTP")
      assert.strictEqual(http.requests[0]!.form["EncryptedPasswd"], "aas_et/master")
      assert.strictEqual(http.requests[0]!.form["app"], "com.google.android.keep")
    }).pipe(Effect.provide(KeepAuth.layer(options).pipe(Layer.provide(http.layer))))
  })

  it.effect("reads its options from configuration", () => {
    const http = mockHttp(() => textResponse("Auth=FROMHTTP\n"))
    const config = Config.all({
      email: Config.String("GKEEP_EMAIL"),
      masterToken: Config.Redacted("GKEEP_MASTER_TOKEN")
    })
    const provider = ConfigProvider.fromUnknown({ GKEEP_EMAIL: "config@example.com", GKEEP_MASTER_TOKEN: "aas_et/c" })
    return Effect.gen(function*() {
      const auth = yield* KeepAuth
      assert.strictEqual(auth.email, "config@example.com")
      assert.strictEqual(http.requests[0]!.form["EncryptedPasswd"], "aas_et/c")
    }).pipe(
      Effect.provide(KeepAuth.layerConfig(config).pipe(Layer.provide(http.layer))),
      Effect.provideService(ConfigProvider.ConfigProvider, provider)
    )
  })
})

describe("KeepAuth.exchangeToken", () => {
  const exchange = { email: "user@example.com", oauthToken: Redacted.make("oauth2_4/browser") }

  it.effect("exchanges a browser login token for a master token", () => {
    const http = mockHttp(() => textResponse("Token=aas_et/master\nEmail=user@example.com\n"))
    return Effect.gen(function*() {
      const masterToken = yield* KeepAuth.exchangeToken(exchange)
      assert.strictEqual(Redacted.value(masterToken), "aas_et/master")

      const form = http.requests[0]!.form
      assert.strictEqual(form["Token"], "oauth2_4/browser")
      assert.strictEqual(form["ACCESS_TOKEN"], "1")
      assert.strictEqual(form["service"], "ac2dm")
      // The same device the session will present later.
      assert.strictEqual(form["androidId"], yield* defaultDeviceId("user@example.com"))
    }).pipe(Effect.provide(GpsOAuth.layer), Effect.provide(http.layer))
  })

  it.effect("fails with the error Google reports", () => {
    const http = mockHttp(() => textResponse("Error=BadAuthentication\n", 403))
    return Effect.gen(function*() {
      const error = yield* Effect.flip(KeepAuth.exchangeToken(exchange))
      assert.strictEqual(error._tag, "LoginError")
      assert.strictEqual(error.message, "BadAuthentication")
    }).pipe(Effect.provide(GpsOAuth.layer), Effect.provide(http.layer))
  })
})

describe("KeepAuth password login", () => {
  const login = { email: "user@example.com", password: Redacted.make("hunter2") }

  it.effect("obtains a master token, then an OAuth token", () => {
    const fake = gpsoauth([{ Auth: "first" }], { Token: "aas_et/new" })
    return Effect.gen(function*() {
      const auth = yield* KeepAuth.makeLogin(login)
      assert.strictEqual(Redacted.value(auth.masterToken), "aas_et/new")
      assert.strictEqual(Redacted.value(yield* auth.authToken), "first")
      assert.strictEqual(Redacted.value(fake.calls[0]!.masterToken), "aas_et/new")
    }).pipe(Effect.provide(fake.layer))
  })

  it.effect("reports when Google wants a browser login", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(KeepAuth.makeLogin(login)).pipe(
        Effect.provide(gpsoauth([], { Error: "NeedsBrowser", Url: "https://accounts.google.com/x" }).layer)
      )
      assert.strictEqual(error._tag, "BrowserLoginRequiredError")
      assert.strictEqual(error._tag === "BrowserLoginRequiredError" ? error.url : undefined, "https://accounts.google.com/x")
    }))

  it.effect("fails with the error and its detail", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(KeepAuth.makeLogin(login)).pipe(
        Effect.provide(gpsoauth([], { Error: "BadAuthentication", ErrorDetail: "Bad password" }).layer)
      )
      assert.strictEqual(error._tag, "LoginError")
      assert.strictEqual(error.message, "BadAuthentication")
      assert.strictEqual(error._tag === "LoginError" ? error.detail : undefined, "Bad password")
    }))
})
