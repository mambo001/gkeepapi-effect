/**
 * Low level Google Keep API client. Mimics the Android Google Keep app.
 *
 * You probably want to use `Keep` instead.
 */
import { Clock, Context, DateTime, Effect, Layer, Random, Schema } from "effect"
import { type HttpClient, HttpClientRequest } from "effect/http"
import { ParseError } from "./Errors.ts"
import * as Api from "./internal/api.ts"
import type { KeepAuth } from "./KeepAuth.ts"
import * as Wire from "./Wire.ts"

export const API_URL = "https://www.googleapis.com/notes/v1/"

/** What the client tells the server it supports. */
const CAPABILITIES = [
  { type: "NC" }, // Color support (Send note color)
  { type: "PI" }, // Pinned support (Send note pinned)
  { type: "LB" }, // Labels support (Send note labels)
  { type: "AN" }, // Annotations support (Send annotations)
  { type: "SH" }, // Sharing support
  { type: "DR" }, // Drawing support
  { type: "TR" }, // Trash support (Stop setting the delete timestamp)
  { type: "IN" }, // Indentation support (Send listitem parent)
  { type: "SNB" }, // Allows modification of shared notes?
  { type: "MI" }, // Concise blob info?
  { type: "CO" } // VSS_SUCCEEDED when off?
]

export interface ChangesOptions {
  /** The local change version. */
  readonly targetVersion?: string | undefined
  /** Nodes to sync up to the server. */
  readonly nodes?: ReadonlyArray<unknown> | undefined
  /** Labels to sync up to the server. */
  readonly labels?: ReadonlyArray<unknown> | undefined
}

const decodeChanges = Schema.decodeUnknownEffect(Wire.Changes)

export class KeepApi extends Context.Service<KeepApi, {
  /** Sync up (and down) all changes. */
  changes(options?: ChangesOptions): Effect.Effect<Wire.Changes, Api.SendError | ParseError>
}>()("gkeepapi-effect/KeepApi") {
  static readonly layer: Layer.Layer<KeepApi, never, KeepAuth | HttpClient.HttpClient> = Layer.effect(
    KeepApi,
    Effect.gen(function*() {
      const api = yield* Api.make

      const createTime = yield* Clock.currentTimeMillis
      const sessionId = `s--${createTime}--${yield* Random.nextIntBetween(1000000000, 9999999999)}`

      const changes = Effect.fn("KeepApi.changes")(function*(options?: ChangesOptions) {
        const nodes = options?.nodes ?? []
        const labels = options?.labels ?? []

        const params = {
          nodes,
          clientTimestamp: DateTime.formatIso(yield* DateTime.now),
          requestHeader: {
            clientSessionId: sessionId,
            clientPlatform: "ANDROID",
            clientVersion: { major: "9", minor: "9", build: "9", revision: "9" },
            capabilities: CAPABILITIES
          },
          // This tells the server what version the client is currently at.
          ...(options?.targetVersion !== undefined ? { targetVersion: options.targetVersion } : {}),
          // Any new or updated labels.
          ...(labels.length > 0 ? { userInfo: { labels } } : {})
        }

        yield* Effect.logDebug(`Syncing ${labels.length} labels and ${nodes.length} nodes`)

        const body = yield* api.send(HttpClientRequest.post(`${API_URL}changes`).pipe(
          HttpClientRequest.bodyJsonUnsafe(params)
        ))
        return yield* Effect.mapError(
          decodeChanges(body),
          (error) => new ParseError({ message: `Parse error in the sync response: ${error.message}`, raw: body })
        )
      })

      return KeepApi.of({ changes })
    })
  )
}
