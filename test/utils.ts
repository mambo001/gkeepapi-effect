import { Effect, Layer, Redacted } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { GpsOAuth } from "../src/GpsOAuth.ts"
import { KeepAuth } from "../src/KeepAuth.ts"

/** A request the mocked HTTP client received. */
export interface RecordedRequest {
  readonly method: string
  readonly url: string
  readonly headers: Readonly<Record<string, string>>
  /** The body, as text. */
  readonly text: string
  /** The body parsed as JSON. */
  readonly json: any
  /** The body parsed as a form. */
  readonly form: Readonly<Record<string, string>>
}

/**
 * An `HttpClient` that answers every request from `handler` and records what
 * it was sent.
 */
export const mockHttp = (handler: (request: RecordedRequest, index: number) => Response) => {
  const requests: Array<RecordedRequest> = []
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      const text = request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : ""
      const recorded: RecordedRequest = {
        method: request.method,
        url: url.toString(),
        headers: { ...request.headers },
        text,
        get json() {
          return JSON.parse(text)
        },
        get form() {
          return Object.fromEntries(new URLSearchParams(text))
        }
      }
      requests.push(recorded)
      return HttpClientResponse.fromWeb(request, handler(recorded, requests.length - 1))
    })
  )
  return { requests, layer: Layer.succeed(HttpClient.HttpClient, client) }
}

export const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

export const textResponse = (body: string, status = 200): Response =>
  new Response(body, { status, headers: { "content-type": "text/plain" } })

/** A `GpsOAuth` that hands out `FAKEAUTH-1`, `FAKEAUTH-2`, ... as OAuth tokens. */
export const fakeGpsOAuth = () => {
  const state = { refreshes: 0 }
  const layer = Layer.succeed(
    GpsOAuth,
    GpsOAuth.of({
      performMasterLogin: () => Effect.succeed({ Token: "FAKETOKEN" }),
      exchangeToken: () => Effect.succeed({ Token: "FAKETOKEN" }),
      performOAuth: () => Effect.sync(() => ({ Auth: `FAKEAUTH-${++state.refreshes}` }))
    })
  )
  return { state, layer }
}

/** An authenticated session for `user@example.com`, backed by {@link fakeGpsOAuth}. */
export const fakeAuth = () => {
  const gpsoauth = fakeGpsOAuth()
  const layer = KeepAuth.layerNoDeps({
    email: "user@example.com",
    masterToken: Redacted.make("FAKETOKEN"),
    deviceId: "0123456789abcdef"
  }).pipe(Layer.provide(gpsoauth.layer))
  return { state: gpsoauth.state, layer }
}
