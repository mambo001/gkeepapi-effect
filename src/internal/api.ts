/**
 * The request handling the three API clients share, a port of gkeepapi's
 * `API` base class.
 */
import { Effect, Option, Predicate, Redacted, Result, Schedule, Schema } from "effect"
import { HttpClient, type HttpClientError, HttpClientRequest, type HttpClientResponse } from "effect/http"
import { ApiError, type LoginError } from "../Errors.ts"
import { KeepAuth } from "../KeepAuth.ts"
import * as Wire from "../Wire.ts"

export const VERSION = "0.1.0"

export const USER_AGENT = `x-gkeepapi-effect/${VERSION}`

/** How many times a request is retried with a fresh token after a 401. */
export const RETRY_COUNT = 2

const TOO_MANY_REQUESTS = 429
const UNAUTHORIZED = 401

class RateLimited extends Schema.TaggedError<RateLimited>()("RateLimited", {
  error: Schema.Unknown
}) {}

class Unauthorized extends Schema.TaggedError<Unauthorized>()("Unauthorized", {
  error: Schema.Unknown
}) {}

/** 2s, 4s, 8s and so on, capped at a minute, for as long as the server asks. */
const rateLimitBackoff = Schedule.min([
  Schedule.exponential("2 seconds"),
  Schedule.spaced("60 seconds")
])

const decodeErrorBody = Schema.decodeUnknownOption(Wire.ErrorBody)

export type SendError = ApiError | LoginError | HttpClientError.HttpClientError

export interface Api {
  /**
   * Send an authenticated request and return the parsed JSON response.
   *
   * Waits and retries while the server rate limits the client, and refreshes
   * the access token when it has expired.
   */
  readonly send: (request: HttpClientRequest.HttpClientRequest) => Effect.Effect<unknown, SendError>
  /** Send an authenticated request, once, and return the raw response. */
  readonly sendRaw: (
    request: HttpClientRequest.HttpClientRequest
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>
}

export const make: Effect.Effect<Api, never, KeepAuth | HttpClient.HttpClient> = Effect.gen(function*() {
  const auth = yield* KeepAuth
  const client = yield* HttpClient.HttpClient

  const sendRaw: Api["sendRaw"] = (request) =>
    Effect.flatMap(auth.authToken, (token) =>
      client.execute(
        HttpClientRequest.setHeaders(request, {
          Authorization: `OAuth ${Redacted.value(token)}`,
          "User-Agent": USER_AGENT
        })
      )).pipe(
        // Keep tracing headers out of requests that imitate the Android app.
        Effect.provideService(HttpClient.TracerPropagationEnabled, false)
      )

  // The API reports errors in the body, so that is what decides the outcome,
  // not the status of the response.
  const attempt = Effect.fnUntraced(function*(request: HttpClientRequest.HttpClientRequest) {
    const response = yield* sendRaw(request)
    const parsed = yield* Effect.result(response.json)
    let code: number
    let error: unknown
    if (Result.isFailure(parsed)) {
      // Not JSON. For an error status that is an error page, of an endpoint
      // that no longer exists for example: report the status.
      if (response.status < 400) {
        return yield* Effect.fail(parsed.failure)
      }
      code = response.status
      error = yield* Effect.catch(response.text, () => Effect.succeed(""))
    } else {
      const body: unknown = parsed.success
      if (!Predicate.hasProperty(body, "error")) {
        return body
      }
      error = body.error
      code = Option.match(decodeErrorBody(body), {
        onNone: () => response.status,
        onSome: (decoded) => decoded.error.code
      })
    }
    if (code === TOO_MANY_REQUESTS) {
      return yield* new RateLimited({ error })
    }
    if (code === UNAUTHORIZED) {
      return yield* new Unauthorized({ error })
    }
    return yield* new ApiError({ code, error })
  })

  const send: Api["send"] = (request) => {
    const rateLimited = attempt(request).pipe(
      Effect.tapError((error) => error._tag === "RateLimited" ? Effect.logDebug("Rate limited...") : Effect.void),
      Effect.retry({ schedule: rateLimitBackoff, while: (error) => error._tag === "RateLimited" }),
      Effect.catchTag("RateLimited", ({ error }) => Effect.fail(new ApiError({ code: TOO_MANY_REQUESTS, error })))
    )

    // OAuth tokens are valid for several hours. When one has expired, request
    // a new one and try again, up to the retry limit.
    const withRefresh = (retriesLeft: number): Effect.Effect<unknown, SendError> =>
      Effect.catchTag(rateLimited, "Unauthorized", ({ error }) =>
        retriesLeft <= 0
          ? Effect.fail(new ApiError({ code: UNAUTHORIZED, error }))
          : Effect.logInfo("Refreshing access token").pipe(
            Effect.andThen(auth.refresh),
            Effect.andThen(withRefresh(retriesLeft - 1))
          ))

    return withRefresh(RETRY_COUNT)
  }

  return { send, sendRaw }
})
