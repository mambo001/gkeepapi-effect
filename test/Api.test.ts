import { assert, describe, it } from "@effect/vitest"
import { DateTime, Effect, Fiber, Layer } from "effect"
import { TestClock } from "effect/testing"
import packageJson from "../package.json" with { type: "json" }
import { USER_AGENT } from "../src/internal/api.ts"
import { KeepApi } from "../src/KeepApi.ts"
import { MediaApi } from "../src/MediaApi.ts"
import * as Node from "../src/Node.ts"
import { RemindersApi } from "../src/RemindersApi.ts"
import { fakeAuth, jsonResponse, mockHttp, type RecordedRequest } from "./utils.ts"

const emptyChanges = { kind: "notes#downSync", toVersion: "v1", truncated: false }
const errorBody = (code: number) => ({ error: { code, message: `error ${code}`, status: "FAILED" } })

/** The API clients on top of a fake session and an HTTP client answering from `handler`. */
const setup = (handler: (request: RecordedRequest, index: number) => Response) => {
  const http = mockHttp(handler)
  const auth = fakeAuth()
  const layer = Layer.mergeAll(KeepApi.layer, MediaApi.layer, RemindersApi.layer).pipe(
    Layer.provide(Layer.mergeAll(auth.layer, http.layer))
  )
  return { requests: http.requests, auth: auth.state, layer }
}

describe("the User-Agent", () => {
  // The version is written out in the source. A release must not forget it.
  it("carries the version of the package", () => {
    assert.strictEqual(USER_AGENT, `x-gkeepapi-effect/${packageJson.version}`)
  })
})

describe("KeepApi", () => {
  it.effect("posts the changes with the request header the Android app sends", () => {
    const { layer, requests } = setup(() => jsonResponse(emptyChanges))
    return Effect.gen(function*() {
      const api = yield* KeepApi
      yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe("2024-06-15T14:30:00.000Z")))
      const changes = yield* api.changes()
      assert.strictEqual(changes.toVersion, "v1")

      const request = requests[0]!
      assert.strictEqual(request.method, "POST")
      assert.strictEqual(request.url, "https://www.googleapis.com/notes/v1/changes")
      assert.strictEqual(request.headers["authorization"], "OAuth FAKEAUTH-1")
      assert.match(request.headers["user-agent"]!, /^x-gkeepapi-effect\//)
      assert.strictEqual(request.headers["content-type"], "application/json")
      assert.notProperty(request.headers, "traceparent")

      const body = request.json
      assert.deepStrictEqual(body.nodes, [])
      assert.strictEqual(body.clientTimestamp, "2024-06-15T14:30:00.000Z")
      assert.match(body.requestHeader.clientSessionId, /^s--\d+--\d{10}$/)
      assert.strictEqual(body.requestHeader.clientPlatform, "ANDROID")
      assert.deepStrictEqual(body.requestHeader.clientVersion, { major: "9", minor: "9", build: "9", revision: "9" })
      assert.deepStrictEqual(
        body.requestHeader.capabilities.map((capability: { type: string }) => capability.type),
        ["NC", "PI", "LB", "AN", "SH", "DR", "TR", "IN", "SNB", "MI", "CO"]
      )
      assert.notProperty(body, "targetVersion")
      assert.notProperty(body, "userInfo")
    }).pipe(Effect.provide(layer))
  })

  it.effect("sends the version, nodes and labels it is given", () => {
    const { layer, requests } = setup(() => jsonResponse(emptyChanges))
    return Effect.gen(function*() {
      const api = yield* KeepApi
      yield* api.changes({ targetVersion: "v0", nodes: [{ id: "n" }], labels: [{ mainId: "l" }] })
      yield* api.changes({ labels: [] })

      assert.strictEqual(requests[0]!.json.targetVersion, "v0")
      assert.deepStrictEqual(requests[0]!.json.nodes, [{ id: "n" }])
      assert.deepStrictEqual(requests[0]!.json.userInfo, { labels: [{ mainId: "l" }] })
      assert.notProperty(requests[1]!.json, "userInfo")
      // One session id for the lifetime of the client.
      assert.strictEqual(
        requests[0]!.json.requestHeader.clientSessionId,
        requests[1]!.json.requestHeader.clientSessionId
      )
    }).pipe(Effect.provide(layer))
  })

  it.effect("refreshes the token and retries after a 401", () => {
    const { auth, layer, requests } = setup((_, index) =>
      index === 0 ? jsonResponse(errorBody(401), 401) : jsonResponse(emptyChanges)
    )
    return Effect.gen(function*() {
      const api = yield* KeepApi
      yield* api.changes()

      assert.strictEqual(requests.length, 2)
      assert.strictEqual(requests[0]!.headers["authorization"], "OAuth FAKEAUTH-1")
      assert.strictEqual(requests[1]!.headers["authorization"], "OAuth FAKEAUTH-2")
      assert.strictEqual(auth.refreshes, 2)
    }).pipe(Effect.provide(layer))
  })

  it.effect("gives up after two refreshes", () => {
    const { auth, layer, requests } = setup(() => jsonResponse(errorBody(401), 401))
    return Effect.gen(function*() {
      const api = yield* KeepApi
      const error = yield* Effect.flip(api.changes())

      assert.strictEqual(error._tag, "ApiError")
      assert.strictEqual(error._tag === "ApiError" ? error.code : undefined, 401)
      assert.strictEqual(requests.length, 3)
      // The initial token plus two refreshes.
      assert.strictEqual(auth.refreshes, 3)
    }).pipe(Effect.provide(layer))
  })

  it.effect("backs off while rate limited", () => {
    const { layer, requests } = setup((_, index) =>
      index < 2 ? jsonResponse(errorBody(429), 429) : jsonResponse(emptyChanges)
    )
    return Effect.gen(function*() {
      const api = yield* KeepApi
      const fiber = yield* Effect.forkChild(api.changes())

      yield* TestClock.adjust("1900 millis")
      assert.strictEqual(requests.length, 1)
      yield* TestClock.adjust("100 millis")
      assert.strictEqual(requests.length, 2)
      yield* TestClock.adjust("3900 millis")
      assert.strictEqual(requests.length, 2)
      yield* TestClock.adjust("100 millis")
      assert.strictEqual(requests.length, 3)

      const changes = yield* Fiber.join(fiber)
      assert.strictEqual(changes.toVersion, "v1")
    }).pipe(Effect.provide(layer))
  })

  it.effect("waits at most a minute between rate limited attempts", () => {
    const { layer, requests } = setup(() => jsonResponse(errorBody(429), 429))
    return Effect.gen(function*() {
      const api = yield* KeepApi
      const fiber = yield* Effect.forkChild(api.changes())

      // 2 + 4 + 8 + 16 + 32 seconds, then every 60 seconds.
      yield* TestClock.adjust("62 seconds")
      assert.strictEqual(requests.length, 6)
      yield* TestClock.adjust("59 seconds")
      assert.strictEqual(requests.length, 6)
      yield* TestClock.adjust("1 seconds")
      assert.strictEqual(requests.length, 7)
      yield* TestClock.adjust("60 seconds")
      assert.strictEqual(requests.length, 8)

      yield* Fiber.interrupt(fiber)
    }).pipe(Effect.provide(layer))
  })

  it.effect("fails with the server's error for anything else", () => {
    const { layer, requests } = setup(() => jsonResponse(errorBody(500), 500))
    return Effect.gen(function*() {
      const api = yield* KeepApi
      const error = yield* Effect.flip(api.changes())

      assert.strictEqual(error._tag, "ApiError")
      if (error._tag === "ApiError") {
        assert.strictEqual(error.code, 500)
        assert.deepStrictEqual(error.error, errorBody(500).error)
      }
      assert.strictEqual(requests.length, 1)
    }).pipe(Effect.provide(layer))
  })

  it.effect("goes by the error in the body, not the status", () => {
    const { layer } = setup(() => jsonResponse(errorBody(403), 200))
    return Effect.gen(function*() {
      const api = yield* KeepApi
      const error = yield* Effect.flip(api.changes())
      assert.strictEqual(error._tag === "ApiError" ? error.code : undefined, 403)
    }).pipe(Effect.provide(layer))
  })

  it.effect("reports an error page by its status", () => {
    const { layer, requests } = setup(() =>
      new Response("<html><title>Error 404 (Not Found)!!1</title></html>", {
        status: 404,
        headers: { "content-type": "text/html" }
      })
    )
    return Effect.gen(function*() {
      const api = yield* KeepApi
      const error = yield* Effect.flip(api.changes())
      assert.strictEqual(error._tag, "ApiError")
      if (error._tag === "ApiError") {
        assert.strictEqual(error.code, 404)
        assert.include(String(error.error), "Not Found")
      }
      assert.strictEqual(requests.length, 1)
    }).pipe(Effect.provide(layer))
  })

  it.effect("backs off for a rate limit that comes as an error page", () => {
    const { layer, requests } = setup((_, index) =>
      index === 0 ? new Response("Too many requests", { status: 429 }) : jsonResponse(emptyChanges)
    )
    return Effect.gen(function*() {
      const api = yield* KeepApi
      const fiber = yield* Effect.forkChild(api.changes())
      yield* TestClock.adjust("2 seconds")
      assert.strictEqual((yield* Fiber.join(fiber)).toVersion, "v1")
      assert.strictEqual(requests.length, 2)
    }).pipe(Effect.provide(layer))
  })

  it.effect("a successful response that is not JSON is a transport error", () => {
    const { layer } = setup(() => new Response("not json", { status: 200 }))
    return Effect.gen(function*() {
      const api = yield* KeepApi
      const error = yield* Effect.flip(api.changes())
      assert.notStrictEqual(error._tag, "ApiError")
      assert.notStrictEqual(error._tag, "ParseError")
    }).pipe(Effect.provide(layer))
  })

  it.effect("fails with a ParseError when the response is not a sync response", () => {
    const { layer } = setup(() => jsonResponse({ unexpected: true }))
    return Effect.gen(function*() {
      const api = yield* KeepApi
      const error = yield* Effect.flip(api.changes())
      assert.strictEqual(error._tag, "ParseError")
    }).pipe(Effect.provide(layer))
  })
})

describe("MediaApi", () => {
  const syncedBlob = (blob?: Node.NodeBlob) => {
    const note = new Node.Note()
    note.serverId = "NOTE_SID"
    const node = new Node.Blob({ parentId: note.id })
    node.serverId = "BLOB_SID"
    node.blob = blob
    note.append(node)
    return node
  }

  it.effect("returns the location the media endpoint redirects to", () => {
    const { layer, requests } = setup(() =>
      new Response(null, { status: 302, headers: { location: "https://lh3.googleusercontent.com/media" } })
    )
    return Effect.gen(function*() {
      const api = yield* MediaApi
      const link = yield* api.get(syncedBlob(new Node.NodeImage()))

      assert.strictEqual(link, "https://lh3.googleusercontent.com/media")
      assert.strictEqual(requests[0]!.method, "GET")
      assert.strictEqual(requests[0]!.url, "https://keep.google.com/media/v2/NOTE_SID/BLOB_SID")
      assert.strictEqual(requests[0]!.headers["authorization"], "OAuth FAKEAUTH-1")
    }).pipe(Effect.provide(layer))
  })

  it.effect("addresses a drawing by its drawing id", () => {
    const { layer, requests } = setup(() => new Response(null, { status: 302, headers: { location: "https://x" } }))
    return Effect.gen(function*() {
      const drawing = new Node.NodeDrawing()
      yield* drawing.load({ type: "DRAWING", drawingInfo: { drawingId: "DRAWING_ID", snapshotData: { type: "IMAGE" } } })

      const api = yield* MediaApi
      yield* api.get(syncedBlob(drawing))
      assert.strictEqual(requests[0]!.url, "https://keep.google.com/media/v2/NOTE_SID/BLOB_SID/DRAWING_ID")
    }).pipe(Effect.provide(layer))
  })

  it.effect("fails for a blob that is not synced yet", () => {
    const { layer, requests } = setup(() => jsonResponse({}))
    return Effect.gen(function*() {
      const api = yield* MediaApi
      const error = yield* Effect.flip(api.get(new Node.Blob()))
      assert.strictEqual(error._tag, "InvalidError")
      assert.strictEqual(requests.length, 0)
    }).pipe(Effect.provide(layer))
  })

  it.effect("fails when there is no redirect", () => {
    const { layer } = setup(() => jsonResponse({}, 404))
    return Effect.gen(function*() {
      const api = yield* MediaApi
      const error = yield* Effect.flip(api.get(syncedBlob()))
      assert.strictEqual(error._tag === "ApiError" ? error.code : undefined, 404)
    }).pipe(Effect.provide(layer))
  })
})

describe("RemindersApi", () => {
  const BASE = "https://www.googleapis.com/reminders/v1internal/reminders/"
  const dtime = DateTime.makeUnsafe("2020-02-27T08:05:09.000Z")
  const dueDate = { year: 2020, month: 2, day: 27, time: { hour: 8, minute: 5, second: 9 } }
  const keepExtension = { reminderVersion: "V2", clientNoteId: "NODE", serverNoteId: "SID" }

  it.effect("creates, updates and deletes reminders", () => {
    const { layer, requests } = setup(() => jsonResponse({}))
    return Effect.gen(function*() {
      const api = yield* RemindersApi
      yield* api.create("NODE", "SID", dtime)
      yield* api.update("NODE", "SID", dtime)
      yield* api.delete("SID")

      const [create, update, del] = requests
      assert.strictEqual(create!.url, `${BASE}create`)
      assert.deepStrictEqual(create!.json.task, { dueDate, snoozed: true, extensions: { keepExtension } })
      assert.deepStrictEqual(create!.json.taskId, { clientAssignedId: "KEEP/v2/SID" })
      assert.deepStrictEqual(create!.json.taskList, [{ systemListId: "MEMENTO" }])
      assert.strictEqual(create!.json.requestParameters.userAgentStructured.clientApplication, "KEEP")

      assert.strictEqual(update!.url, `${BASE}update`)
      assert.deepStrictEqual(update!.json.newTask, { dueDate, snoozed: true, extensions: { keepExtension } })
      assert.deepStrictEqual(update!.json.updateMask.updateField, [
        "ARCHIVED",
        "DUE_DATE",
        "EXTENSIONS",
        "LOCATION",
        "TITLE"
      ])

      assert.strictEqual(del!.url, `${BASE}batchmutate`)
      assert.deepStrictEqual(del!.json.batchedRequest, [
        { deleteTask: { taskId: [{ clientAssignedId: "KEEP/v2/SID" }] } }
      ])
    }).pipe(Effect.provide(layer))
  })

  it.effect("a zoned due date contributes its local fields", () => {
    const { layer, requests } = setup(() => jsonResponse({}))
    return Effect.gen(function*() {
      const api = yield* RemindersApi
      yield* api.create("NODE", "SID", DateTime.makeZonedUnsafe(dtime, { timeZone: "Asia/Manila" }))
      assert.deepStrictEqual(requests[0]!.json.task.dueDate.time, { hour: 16, minute: 5, second: 9 })
    }).pipe(Effect.provide(layer))
  })

  it.effect("lists reminders and their history", () => {
    const { layer, requests } = setup(() => jsonResponse({ storageVersion: "23877" }))
    return Effect.gen(function*() {
      const api = yield* RemindersApi
      yield* TestClock.setTime(1_600_000_000_000)
      const listed = yield* api.list()
      yield* api.list(false)
      yield* api.history("23877")

      assert.deepStrictEqual(listed, { storageVersion: "23877" })
      const [master, instances, history] = requests
      assert.strictEqual(master!.url, `${BASE}list`)
      assert.deepStrictEqual(master!.json.recurrenceOptions, { collapseMode: "MASTER_ONLY" })
      assert.isTrue(master!.json.includeArchived)

      assert.deepStrictEqual(instances!.json.recurrenceOptions, { collapseMode: "INSTANCES_ONLY", recurrencesOnly: true })
      assert.strictEqual(instances!.json.dueAfterMs, 1_600_000_000_000 - 365 * 24 * 60 * 60 * 1000)
      assert.strictEqual(instances!.json.dueBeforeMs, 1_600_000_000_000 + 24 * 60 * 60 * 1000)

      assert.strictEqual(history!.url, `${BASE}history`)
      assert.strictEqual(history!.json.storageVersion, "23877")
      assert.isTrue(history!.json.includeSnoozePresetUpdates)
    }).pipe(Effect.provide(layer))
  })
})
