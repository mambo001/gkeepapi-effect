/**
 * Low level Google Media API client. Mimics the Android Google Keep app.
 *
 * You probably want to use `Keep` instead.
 */
import { Context, Effect, Layer } from "effect"
import { FetchHttpClient, type HttpClient, type HttpClientError, HttpClientRequest } from "effect/http"
import { ApiError, InvalidError } from "./Errors.ts"
import * as Api from "./internal/api.ts"
import type { KeepAuth } from "./KeepAuth.ts"
import { type Blob, NodeDrawing } from "./Node.ts"

export const API_URL = "https://keep.google.com/media/v2/"

export class MediaApi extends Context.Service<MediaApi, {
  /** Get the canonical link to a media blob. The link is short-lived. */
  get(blob: Blob): Effect.Effect<string, InvalidError | ApiError | HttpClientError.HttpClientError>
}>()("gkeepapi-effect/MediaApi") {
  static readonly layer: Layer.Layer<MediaApi, never, KeepAuth | HttpClient.HttpClient> = Layer.effect(
    MediaApi,
    Effect.gen(function*() {
      const api = yield* Api.make

      const get = Effect.fn("MediaApi.get")(function*(blob: Blob) {
        const parentServerId = blob.parent?.serverId
        if (parentServerId === undefined || blob.serverId === undefined) {
          return yield* new InvalidError({ message: "The blob and its note must be synced before it has a link" })
        }

        let url = `${API_URL}${parentServerId}/${blob.serverId}`
        if (blob.blob instanceof NodeDrawing && blob.blob.drawingInfo !== undefined) {
          url += `/${blob.blob.drawingInfo.drawingId}`
        }

        // The link is the target of a redirect, so the redirect must not be
        // followed. Only the fetch client follows them on its own.
        const response = yield* api.sendRaw(HttpClientRequest.get(url)).pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" })
        )
        const location = response.headers["location"]
        if (location === undefined) {
          return yield* new ApiError({ code: response.status, error: "The response did not redirect to the media" })
        }
        return location
      })

      return MediaApi.of({ get })
    })
  )
}
