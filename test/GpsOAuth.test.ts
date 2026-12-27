import { assert, describe, it } from "@effect/vitest"
import { Effect, Redacted, Result } from "effect"
import { Base64 } from "effect/encoding"
import { constants, generateKeyPairSync, privateDecrypt } from "node:crypto"
import * as GpsOAuth from "../src/GpsOAuth.ts"
import { mockHttp, textResponse } from "./utils.ts"

const EMAIL = "someone@example.com"
const ANDROID_ID = "0123456789abcdef"
const SIG = "38918a453d07199354f8b19af05ec6562ced5788"

const b64UrlToBytes = (value: string): Uint8Array => new Uint8Array(Buffer.from(value, "base64url"))

describe("keys", () => {
  it("extracts the modulus and exponent of the Google Play Services key", () => {
    const key = GpsOAuth.ANDROID_KEY_7_3_29
    assert.strictEqual(key.modulus.length, 128)
    assert.deepStrictEqual(Array.from(key.exponent), [1, 0, 1])
  })

  it("serializes the key back to the bytes it came from", () => {
    const bytes = Result.getOrThrow(Base64.decode(GpsOAuth.B64_KEY_7_3_29))
    assert.deepStrictEqual(GpsOAuth.keyToStruct(GpsOAuth.ANDROID_KEY_7_3_29), bytes)
  })

  it("rejects invalid base64", () => {
    assert.isTrue(Result.isFailure(GpsOAuth.keyFromB64("not base64!")))
  })
})

describe("constructSignature", () => {
  // The same check gpsoauth's own test suite makes: a version byte followed
  // by the fingerprint of the key, which Python computes as 571be0a4.
  it.effect("starts with the fingerprint of the key", () =>
    Effect.gen(function*() {
      const signature = yield* GpsOAuth.constructSignature("user@gmail.com", Redacted.make("test"))
      assert.isTrue(signature.startsWith("AFcb4K"))
      const bytes = b64UrlToBytes(signature)
      assert.strictEqual(bytes.length, 133)
      assert.deepStrictEqual(Array.from(bytes.slice(0, 5)), [0x00, 0x57, 0x1b, 0xe0, 0xa4])
      // Padded url-safe base64, as Python's urlsafe_b64encode produces.
      assert.strictEqual(signature.length, 180)
      assert.notInclude(signature, "+")
      assert.notInclude(signature, "/")
    }))

  it.effect("is randomized", () =>
    Effect.gen(function*() {
      const a = yield* GpsOAuth.constructSignature(EMAIL, Redacted.make("pw"))
      const b = yield* GpsOAuth.constructSignature(EMAIL, Redacted.make("pw"))
      assert.notStrictEqual(a, b)
    }))

  it.effect("encrypts the email and password with RSA-OAEP and SHA-1", () =>
    Effect.gen(function*() {
      const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 1024 })
      const jwk = publicKey.export({ format: "jwk" })
      const key: GpsOAuth.AndroidKey = { modulus: b64UrlToBytes(jwk.n!), exponent: b64UrlToBytes(jwk.e!) }

      const signature = yield* GpsOAuth.constructSignature(EMAIL, Redacted.make("hunter2"), key)
      const encrypted = b64UrlToBytes(signature).slice(5)
      const decrypted = privateDecrypt(
        { key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha1" },
        encrypted
      )
      assert.strictEqual(decrypted.toString("utf8"), `${EMAIL}\u0000hunter2`)
    }))

  it.effect("fails when the login does not fit in the key", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(GpsOAuth.constructSignature(EMAIL, Redacted.make("x".repeat(100))))
      assert.strictEqual(error._tag, "LoginError")
    }))
})

describe("parseAuthResponse", () => {
  it("splits lines into fields", () => {
    assert.deepStrictEqual(
      GpsOAuth.parseAuthResponse("SID=abc\nAuth=x=y=z\n\nissueAdvice=auto\nflag\n"),
      { SID: "abc", Auth: "x=y=z", issueAdvice: "auto", flag: "" }
    )
  })
})

// The expected fields and their order come from gpsoauth's test_builders.py.
describe("request builders", () => {
  const masterFields = (credentials: Record<string, string>, options: Record<string, string> = {}) => ({
    accountType: "HOSTED_OR_GOOGLE",
    Email: EMAIL,
    has_permission: "1",
    add_account: "1",
    ...credentials,
    service: options["service"] ?? "ac2dm",
    source: "android",
    androidId: ANDROID_ID,
    device_country: options["device_country"] ?? "us",
    operatorCountry: options["operator_country"] ?? "us",
    lang: options["lang"] ?? "en",
    sdk_version: options["sdk_version"] ?? "17",
    google_play_services_version: "240913000",
    client_sig: options["client_sig"] ?? SIG,
    callerSig: options["client_sig"] ?? SIG,
    droidguard_results: "dummy123"
  })

  const overrides = {
    service: "sj",
    deviceCountry: "gb",
    operatorCountry: "de",
    lang: "fr",
    sdkVersion: 30
  }
  const overridden = { service: "sj", device_country: "gb", operator_country: "de", lang: "fr", sdk_version: "30" }

  it.effect("master login", () =>
    Effect.gen(function*() {
      const data = yield* GpsOAuth.buildMasterLoginData({
        email: EMAIL,
        password: Redacted.make("apassword"),
        androidId: ANDROID_ID
      })
      const expected = masterFields({ EncryptedPasswd: data["EncryptedPasswd"]! })
      assert.deepStrictEqual(Object.entries(data), Object.entries(expected))
      assert.isTrue(data["EncryptedPasswd"]!.startsWith("AFcb4K"))

      const custom = yield* GpsOAuth.buildMasterLoginData({
        email: EMAIL,
        password: Redacted.make("apassword"),
        androidId: ANDROID_ID,
        clientSig: "invented-sig",
        ...overrides
      })
      assert.deepStrictEqual(
        Object.entries(custom),
        Object.entries(
          masterFields({ EncryptedPasswd: custom["EncryptedPasswd"]! }, { ...overridden, client_sig: "invented-sig" })
        )
      )
    }))

  it("exchange token", () => {
    const token = { ACCESS_TOKEN: "1", Token: "oauth2_4/invented" }
    const base = { email: EMAIL, token: Redacted.make("oauth2_4/invented"), androidId: ANDROID_ID }
    assert.deepStrictEqual(
      Object.entries(GpsOAuth.buildExchangeTokenData(base)),
      Object.entries(masterFields(token))
    )
    assert.deepStrictEqual(
      Object.entries(GpsOAuth.buildExchangeTokenData({ ...base, clientSig: "invented-sig", ...overrides })),
      Object.entries(masterFields(token, { ...overridden, client_sig: "invented-sig" }))
    )
  })

  it("oauth", () => {
    const data = GpsOAuth.buildOAuthData({
      email: EMAIL,
      masterToken: Redacted.make("aas_et/invented"),
      androidId: ANDROID_ID,
      service: "oauth2:invented",
      app: "com.example.app",
      clientSig: "invented-client-sig"
    })
    assert.deepStrictEqual(Object.entries(data), [
      ["accountType", "HOSTED_OR_GOOGLE"],
      ["Email", EMAIL],
      ["has_permission", "1"],
      ["EncryptedPasswd", "aas_et/invented"],
      ["service", "oauth2:invented"],
      ["source", "android"],
      ["androidId", ANDROID_ID],
      ["app", "com.example.app"],
      ["client_sig", "invented-client-sig"],
      ["device_country", "us"],
      ["operatorCountry", "us"],
      ["lang", "en"],
      ["sdk_version", "17"],
      ["google_play_services_version", "240913000"]
    ])
  })
})

describe("GpsOAuth", () => {
  it.effect("posts a form to the auth endpoint and parses the response", () => {
    const http = mockHttp(() => textResponse("SID=1\nLSID=2\nAuth=FAKEAUTH\nissueAdvice=auto\n"))
    return Effect.gen(function*() {
      const gpsoauth = yield* GpsOAuth.GpsOAuth
      const response = yield* gpsoauth.performOAuth({
        email: EMAIL,
        masterToken: Redacted.make("aas_et/invented"),
        androidId: ANDROID_ID,
        service: "oauth2:invented",
        app: "com.example.app",
        clientSig: "invented-client-sig"
      })
      assert.deepStrictEqual(response, { SID: "1", LSID: "2", Auth: "FAKEAUTH", issueAdvice: "auto" })

      assert.strictEqual(http.requests.length, 1)
      const request = http.requests[0]!
      assert.strictEqual(request.method, "POST")
      assert.strictEqual(request.url, "https://android.clients.google.com/auth")
      assert.strictEqual(request.headers["user-agent"], "GoogleAuth/1.4")
      assert.strictEqual(request.headers["accept-encoding"], "identity")
      assert.strictEqual(request.headers["content-type"], "application/x-www-form-urlencoded")
      assert.notProperty(request.headers, "traceparent")
      assert.notProperty(request.headers, "b3")
      assert.strictEqual(request.form["EncryptedPasswd"], "aas_et/invented")
      assert.strictEqual(request.form["service"], "oauth2:invented")
    }).pipe(Effect.provide(GpsOAuth.GpsOAuth.layer), Effect.provide(http.layer))
  })

  it.effect("a rejected login is a response with an Error field, not a failure", () => {
    const http = mockHttp(() => textResponse("Error=BadAuthentication\n", 403))
    return Effect.gen(function*() {
      const gpsoauth = yield* GpsOAuth.GpsOAuth
      const response = yield* gpsoauth.exchangeToken({
        email: EMAIL,
        token: Redacted.make("oauth2_4/invented"),
        androidId: ANDROID_ID
      })
      assert.deepStrictEqual(response, { Error: "BadAuthentication" })
      assert.strictEqual(http.requests[0]!.form["Token"], "oauth2_4/invented")
      assert.strictEqual(http.requests[0]!.form["ACCESS_TOKEN"], "1")
    }).pipe(Effect.provide(GpsOAuth.GpsOAuth.layer), Effect.provide(http.layer))
  })

  it.effect("a master login sends the encrypted password", () => {
    const http = mockHttp(() => textResponse("Token=aas_et/master\nEmail=someone@example.com\n"))
    return Effect.gen(function*() {
      const gpsoauth = yield* GpsOAuth.GpsOAuth
      const response = yield* gpsoauth.performMasterLogin({
        email: EMAIL,
        password: Redacted.make("apassword"),
        androidId: ANDROID_ID
      })
      assert.strictEqual(response["Token"], "aas_et/master")
      const form = http.requests[0]!.form
      assert.isTrue(form["EncryptedPasswd"]!.startsWith("AFcb4K"))
      assert.notInclude(http.requests[0]!.text, "apassword")
    }).pipe(Effect.provide(GpsOAuth.GpsOAuth.layer), Effect.provide(http.layer))
  })
})
