/**
 * Low level Google Reminders API client. Mimics the Android Google Keep app.
 *
 * As in gkeepapi, reminders are not part of `Keep.sync`. This client only
 * exposes the raw endpoints, and returns their responses undecoded.
 */
import { Clock, Context, DateTime, Effect, Layer } from "effect"
import { type HttpClient, HttpClientRequest } from "effect/http"
import * as Api from "./internal/api.ts"
import type { KeepAuth } from "./KeepAuth.ts"

export const API_URL = "https://www.googleapis.com/reminders/v1internal/reminders/"

const STATIC_PARAMS = {
  taskList: [
    { systemListId: "MEMENTO" }
  ],
  requestParameters: {
    userAgentStructured: {
      clientApplication: "KEEP",
      clientApplicationVersion: {
        major: "9",
        minor: "9.9.9.9"
      },
      clientPlatform: "ANDROID"
    }
  }
}

/**
 * The due date of a reminder is sent as calendar fields. A zoned `DateTime`
 * contributes its local fields, a UTC one its UTC fields.
 */
const dueDate = (dtime: DateTime.DateTime) => {
  const parts = DateTime.toParts(dtime)
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    time: {
      hour: parts.hour,
      minute: parts.minute,
      second: parts.second
    }
  }
}

const task = (nodeId: string, nodeServerId: string, dtime: DateTime.DateTime) => ({
  dueDate: dueDate(dtime),
  snoozed: true,
  extensions: {
    keepExtension: {
      reminderVersion: "V2",
      clientNoteId: nodeId,
      serverNoteId: nodeServerId
    }
  }
})

const taskId = (nodeServerId: string) => ({ clientAssignedId: `KEEP/v2/${nodeServerId}` })

export class RemindersApi extends Context.Service<RemindersApi, {
  /**
   * Create a new reminder.
   *
   * @param nodeId The note id.
   * @param nodeServerId The note server id.
   * @param dtime The due date of this reminder.
   */
  create(nodeId: string, nodeServerId: string, dtime: DateTime.DateTime): Effect.Effect<unknown, Api.SendError>
  /** Update an existing reminder. */
  update(nodeId: string, nodeServerId: string, dtime: DateTime.DateTime): Effect.Effect<unknown, Api.SendError>
  /** Delete an existing reminder. */
  delete(nodeServerId: string): Effect.Effect<unknown, Api.SendError>
  /**
   * List current reminders.
   *
   * @param master Whether to list the reminders themselves (the default), or
   * the occurrences of recurring ones over the past year.
   */
  list(master?: boolean): Effect.Effect<unknown, Api.SendError>
  /**
   * Get reminder changes.
   *
   * @param storageVersion The local storage version.
   */
  history(storageVersion: string): Effect.Effect<unknown, Api.SendError>
}>()("gkeepapi-effect/RemindersApi") {
  static readonly layer: Layer.Layer<RemindersApi, never, KeepAuth | HttpClient.HttpClient> = Layer.effect(
    RemindersApi,
    Effect.gen(function*() {
      const api = yield* Api.make

      const post = (endpoint: string, params: object) =>
        api.send(HttpClientRequest.post(`${API_URL}${endpoint}`).pipe(HttpClientRequest.bodyJsonUnsafe(params)))

      return RemindersApi.of({
        create: Effect.fn("RemindersApi.create")(function*(nodeId, nodeServerId, dtime) {
          return yield* post("create", {
            ...STATIC_PARAMS,
            task: task(nodeId, nodeServerId, dtime),
            taskId: taskId(nodeServerId)
          })
        }),

        update: Effect.fn("RemindersApi.update")(function*(nodeId, nodeServerId, dtime) {
          return yield* post("update", {
            ...STATIC_PARAMS,
            newTask: task(nodeId, nodeServerId, dtime),
            taskId: taskId(nodeServerId),
            updateMask: {
              updateField: ["ARCHIVED", "DUE_DATE", "EXTENSIONS", "LOCATION", "TITLE"]
            }
          })
        }),

        delete: Effect.fn("RemindersApi.delete")(function*(nodeServerId) {
          return yield* post("batchmutate", {
            ...STATIC_PARAMS,
            batchedRequest: [
              { deleteTask: { taskId: [taskId(nodeServerId)] } }
            ]
          })
        }),

        list: Effect.fn("RemindersApi.list")(function*(master = true) {
          if (master) {
            return yield* post("list", {
              ...STATIC_PARAMS,
              recurrenceOptions: { collapseMode: "MASTER_ONLY" },
              includeArchived: true,
              includeDeleted: false
            })
          }
          const now = yield* Clock.currentTimeMillis
          return yield* post("list", {
            ...STATIC_PARAMS,
            recurrenceOptions: { collapseMode: "INSTANCES_ONLY", recurrencesOnly: true },
            includeArchived: false,
            includeCompleted: false,
            includeDeleted: false,
            dueAfterMs: now - 365 * 24 * 60 * 60 * 1000,
            dueBeforeMs: now + 24 * 60 * 60 * 1000,
            recurrenceId: []
          })
        }),

        history: Effect.fn("RemindersApi.history")(function*(storageVersion) {
          return yield* post("history", {
            storageVersion,
            includeSnoozePresetUpdates: true,
            ...STATIC_PARAMS
          })
        })
      })
    })
  )
}
