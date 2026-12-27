import { assert, describe, it } from "@effect/vitest"
import { DateTime, Effect, Layer, Option } from "effect"
import { TestClock } from "effect/testing"
import { Keep } from "../src/Keep.ts"
import * as Node from "../src/Node.ts"
import keep00 from "./fixtures/keep-00.json" with { type: "json" }
import pythonDump from "./fixtures/keep-00.python-dump.json" with { type: "json" }
import keep01 from "./fixtures/keep-01.json" with { type: "json" }
import keep02 from "./fixtures/keep-02.json" with { type: "json" }
import { fakeAuth, jsonResponse, mockHttp, type RecordedRequest } from "./utils.ts"

/** A `Keep` on top of a fake session and an HTTP client answering from `handler`. */
const setup = (handler: (request: RecordedRequest, index: number) => Response) => {
  const http = mockHttp(handler)
  const layer = Keep.layer.pipe(Layer.provide(Layer.mergeAll(fakeAuth().layer, http.layer)))
  return { requests: http.requests, layer }
}

/** Answers the sync requests with `responses`, in order. */
const respondWith = (...responses: ReadonlyArray<unknown>) =>
  setup((_, index) => jsonResponse(responses[index] ?? { toVersion: `v${index}`, truncated: false }))

const changes = (toVersion: string, nodes: ReadonlyArray<unknown> = [], extra: object = {}) => ({
  kind: "notes#downSync",
  toVersion,
  nodes,
  truncated: false,
  ...extra
})

/** The server's view of a node the client sent up: it gains a server id and a version. */
const acknowledged = (raw: any, serverId: string) => ({ ...raw, serverId, baseVersion: "1" })

/** Python writes microseconds where this library writes milliseconds. */
const normalizeTimestamps = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value).replace(/(\.\d{3})\d{3}Z"/g, '$1Z"'))

/**
 * The server sends no `sortValue` for most blobs, so both libraries make up a
 * random one. Those cannot be compared.
 */
const unsorted = new Set(keep00.nodes.filter((node) => !("sortValue" in node)).map((node) => node.id))
const withoutRandomSort = <A extends { readonly id: string }>(node: A): A =>
  unsorted.has(node.id) ? { ...node, sortValue: "random" } : node

describe("Keep sync", () => {
  // The test from gkeepapi's test_client.py.
  it.effect("loads a full sync", () => {
    const { layer, requests } = respondWith(keep00)
    return Effect.gen(function*() {
      const keep = yield* Keep
      yield* keep.sync()

      assert.strictEqual((yield* keep.all).length, 39)
      assert.strictEqual((yield* keep.labels).length, 3)
      assert.notProperty(requests[0]!.json, "targetVersion")
      assert.deepStrictEqual(requests[0]!.json.nodes, [])
    }).pipe(Effect.provide(layer))
  })

  it.effect("builds the tree: note text, list items, blobs and labels", () => {
    const { layer } = respondWith(keep00)
    return Effect.gen(function*() {
      const keep = yield* Keep
      yield* keep.sync()
      const all = yield* keep.all

      assert.strictEqual(all.filter((node) => node instanceof Node.Note).length, 28)
      assert.strictEqual(all.filter((node) => node instanceof Node.List).length, 11)
      assert.strictEqual(all.flatMap((node) => node.blobs).length, 14)
      // Every one of the 55 list items hangs off a note or a list.
      assert.strictEqual(
        all.flatMap((node) => node.children).filter((node) => node instanceof Node.ListItem).length,
        55
      )
      for (const node of all) {
        assert.isFalse(node.dirty)
        assert.strictEqual(node.parent?.id, Node.Root.ID)
      }

      const labelled = all.filter((node) => node.labels.length > 0)
      assert.strictEqual(labelled.length, 1)
      assert.deepStrictEqual(labelled[0]!.labels.all().map((label) => label.name).sort(), ["xxx", "zzz"])

      const shared = all.find((node) => node.collaborators.length > 0)
      assert.deepStrictEqual(shared?.collaborators.all(), ["other@example.com", "test@example.com"])

      const categorized = all.find((node) => node.annotations.category !== undefined)
      assert.strictEqual(categorized?.annotations.category, Node.CategoryValue.Movies)
      assert.isTrue(all.some((node) => node.annotations.links.length > 0))
    }).pipe(Effect.provide(layer))
  })

  it.effect("continues from the version it reached", () => {
    const { layer, requests } = respondWith(keep00, keep01, keep02)
    return Effect.gen(function*() {
      const keep = yield* Keep
      yield* keep.sync()
      yield* keep.sync()

      assert.strictEqual(requests[1]!.json.targetVersion, keep00.toVersion)
      assert.strictEqual((yield* keep.all).length, 40)
      const added = Option.getOrThrow(yield* keep.get("17084da1cc1.97dda8b1f14635ed"))
      assert.instanceOf(added, Node.Note)
      assert.strictEqual(added.text, "Wow")

      yield* keep.sync()
      assert.strictEqual(requests[2]!.json.targetVersion, keep01.toVersion)
      assert.strictEqual((yield* keep.all).length, 41)
      assert.strictEqual(Option.getOrThrow(yield* keep.get(keep02.nodes[0]!.id)).title, "Test")
    }).pipe(Effect.provide(layer))
  })

  it.effect("keeps fetching while the response is truncated", () => {
    const { layer, requests } = respondWith(
      { ...keep01, truncated: true },
      keep02
    )
    return Effect.gen(function*() {
      const keep = yield* Keep
      yield* keep.sync()

      assert.strictEqual(requests.length, 2)
      assert.strictEqual(requests[1]!.json.targetVersion, keep01.toVersion)
      assert.strictEqual((yield* keep.all).length, 2)
    }).pipe(Effect.provide(layer))
  })

  it.effect("sends new and changed nodes up, once", () => {
    const { layer, requests } = setup((request, index) =>
      index === 1
        ? jsonResponse(changes("v2", request.json.nodes.map((raw: any, i: number) => acknowledged(raw, `SID-${i}`))))
        : jsonResponse(changes(`v${index + 1}`))
    )
    return Effect.gen(function*() {
      const keep = yield* Keep
      yield* keep.sync()

      const note = yield* keep.createNote("Todo", "Eat breakfast")
      note.pinned = true
      note.color = Node.ColorValue.Red
      assert.isTrue(note.dirty)
      assert.isTrue(note.isNew)
      yield* keep.sync()

      const sent = requests[1]!.json.nodes
      assert.strictEqual(sent.length, 2)
      assert.strictEqual(sent[0].type, "NOTE")
      assert.strictEqual(sent[0].title, "Todo")
      assert.strictEqual(sent[0].isPinned, true)
      assert.strictEqual(sent[0].color, "RED")
      assert.strictEqual(sent[0].parentId, "root")
      assert.notProperty(sent[0], "_dirty")
      assert.strictEqual(sent[1].type, "LIST_ITEM")
      assert.strictEqual(sent[1].text, "Eat breakfast")
      assert.strictEqual(sent[1].parentId, note.id)

      // The server's answer is loaded into the same objects.
      assert.isFalse(note.dirty)
      assert.isFalse(note.isNew)
      assert.strictEqual(note.serverId, "SID-0")
      assert.strictEqual(Option.getOrThrow(yield* keep.get("SID-0")), note)
      assert.strictEqual(Option.getOrThrow(yield* keep.get(note.id)), note)
      assert.strictEqual((yield* keep.all).length, 1)

      // Nothing changed since, so nothing is sent.
      yield* keep.sync()
      assert.deepStrictEqual(requests[2]!.json.nodes, [])
      assert.strictEqual(requests[2]!.json.targetVersion, "v2")

      // An edit of the text only dirties the list item holding it, and the
      // note above it.
      note.text = "Eat lunch"
      yield* keep.sync()
      assert.deepStrictEqual(requests[3]!.json.nodes.map((raw: any) => raw.type), ["NOTE", "LIST_ITEM"])
      assert.strictEqual(requests[3]!.json.nodes[1].baseVersion, "1")
    }).pipe(Effect.provide(layer))
  })

  it.effect("a failed sync leaves the changes to be sent again", () => {
    const { layer, requests } = setup((_, index) =>
      index === 0 ? jsonResponse({ error: { code: 503 } }, 503) : jsonResponse(changes("v1"))
    )
    return Effect.gen(function*() {
      const keep = yield* Keep
      const note = yield* keep.createNote("Title", "Text")
      const label = yield* keep.createLabel("work")

      const error = yield* Effect.flip(keep.sync())
      assert.strictEqual(error._tag, "ApiError")
      assert.isTrue(note.dirty)
      assert.isTrue(label.dirty)

      yield* keep.sync()
      assert.deepStrictEqual(requests[1]!.json.nodes.map((raw: any) => raw.type), ["NOTE", "LIST_ITEM"])
      assert.strictEqual(requests[1]!.json.userInfo.labels[0].name, "work")
      assert.isFalse(note.dirty)
    }).pipe(Effect.provide(layer))
  })

  it.effect("removes nodes the server deleted", () => {
    const [note, item] = keep01.nodes
    const { layer } = respondWith(
      keep01,
      changes("v2", [{ kind: "notes#node", id: item!.id, serverId: item!.serverId }]),
      changes("v3", [{ kind: "notes#node", id: note!.id }, { kind: "notes#node", id: "never-seen" }])
    )
    return Effect.gen(function*() {
      const keep = yield* Keep
      yield* keep.sync()
      const node = Option.getOrThrow(yield* keep.get(note!.id))
      assert.strictEqual(node.children.length, 1)

      yield* keep.sync()
      assert.strictEqual(node.children.length, 0)
      // A remote deletion is not a local change.
      assert.isFalse(node.dirty)

      yield* keep.sync()
      assert.strictEqual((yield* keep.all).length, 0)
      assert.isTrue(Option.isNone(yield* keep.get(note!.id)))
      assert.isTrue(Option.isNone(yield* keep.get(note!.serverId)))
    }).pipe(Effect.provide(layer))
  })

  it.effect("applies indentation changes from the server", () => {
    const list = { ...keep01.nodes[0]!, id: "list", type: "LIST" }
    const item = (id: string, extra: object = {}) => ({ ...keep01.nodes[1]!, id, parentId: "list", ...extra })
    const { layer } = respondWith(
      changes("v1", [list, item("a"), item("b", { superListItemId: "a" })]),
      changes("v2", [item("b", { superListItemId: "" })])
    )
    return Effect.gen(function*() {
      const keep = yield* Keep
      yield* keep.sync()
      const node = Option.getOrThrow(yield* keep.get("list")) as Node.List
      const [a, b] = ["a", "b"].map((id) => node.get(id) as Node.ListItem)

      assert.isTrue(b!.indented)
      assert.strictEqual(b!.parentItem, a)
      assert.deepStrictEqual(a!.subitems, [b!])
      assert.isFalse(node.dirty)

      yield* keep.sync()
      assert.isFalse(b!.indented)
      assert.deepStrictEqual(a!.subitems, [])
      assert.isFalse(node.dirty)
    }).pipe(Effect.provide(layer))
  })

  it.effect("skips nodes of a type it does not know", () => {
    const { layer } = respondWith(changes("v1", [...keep01.nodes, { ...keep01.nodes[0], id: "x", type: "HOLOGRAM" }]))
    return Effect.gen(function*() {
      const keep = yield* Keep
      yield* keep.sync()
      assert.strictEqual((yield* keep.all).length, 1)
    }).pipe(Effect.provide(layer))
  })

  it.effect("fails when the server asks for a resync or an upgrade", () => {
    const { layer } = respondWith(
      changes("v1", [], { forceFullResync: true }),
      changes("v2", [], { upgradeRecommended: true })
    )
    return Effect.gen(function*() {
      const keep = yield* Keep
      assert.strictEqual((yield* Effect.flip(keep.sync()))._tag, "ResyncRequiredError")
      assert.strictEqual((yield* Effect.flip(keep.sync()))._tag, "UpgradeRecommendedError")
    }).pipe(Effect.provide(layer))
  })

  it.effect("fails on a merge conflict", () => {
    const { layer } = respondWith(changes("v1", [{ ...keep01.nodes[0], mergeConflict: { token: "t" } }]))
    return Effect.gen(function*() {
      const keep = yield* Keep
      assert.strictEqual((yield* Effect.flip(keep.sync()))._tag, "MergeError")
    }).pipe(Effect.provide(layer))
  })

  it.effect("recovers when a response fails to load half way", () => {
    const [note, item] = keep01.nodes
    const { layer, requests } = respondWith(
      changes("v1", [note, { ...item, timestamps: { created: "yesterday" } }]),
      changes("v1", [note, item])
    )
    return Effect.gen(function*() {
      const keep = yield* Keep
      assert.strictEqual((yield* Effect.flip(keep.sync()))._tag, "ParseError")
      assert.strictEqual((yield* keep.all).length, 0)

      // The version did not advance, so the server sends the same nodes again.
      yield* keep.sync()
      assert.notProperty(requests[1]!.json, "targetVersion")
      const loaded = yield* keep.all
      assert.strictEqual(loaded.length, 1)
      assert.strictEqual(loaded[0]!.text, "Wow")
    }).pipe(Effect.provide(layer))
  })

  it.effect("a resync discards the local state and starts from scratch", () => {
    const { layer, requests } = respondWith(keep01, keep02)
    return Effect.gen(function*() {
      const keep = yield* Keep
      yield* keep.sync()
      yield* keep.createNote("unsynced")

      yield* keep.sync({ resync: true })
      assert.notProperty(requests[1]!.json, "targetVersion")
      assert.deepStrictEqual(requests[1]!.json.nodes, [])
      assert.deepStrictEqual((yield* keep.all).map((node) => node.title), ["Test"])
    }).pipe(Effect.provide(layer))
  })

  it.effect("replaces the labels with the ones the server sends", () => {
    const label = (mainId: string, name: string) => ({
      mainId,
      name,
      timestamps: { created: "2018-08-15T00:20:40.018Z", updated: "2018-08-19T19:17:51.492Z" }
    })
    const { layer } = respondWith(
      changes("v1", [], { userInfo: { labels: [label("a", "one"), label("b", "two")] } }),
      changes("v2", [], { userInfo: { labels: [label("a", "uno")] } })
    )
    return Effect.gen(function*() {
      const keep = yield* Keep
      yield* keep.sync()
      const one = Option.getOrThrow(yield* keep.getLabel("a"))

      yield* keep.sync()
      assert.deepStrictEqual((yield* keep.labels).map((l) => l.name), ["uno"])
      // An updated label keeps its identity.
      assert.strictEqual(Option.getOrThrow(yield* keep.getLabel("a")), one)
      assert.isTrue(Option.isNone(yield* keep.getLabel("b")))
    }).pipe(Effect.provide(layer))
  })
})

describe("Keep notes and lists", () => {
  it.effect("creates lists with their items in order", () => {
    const { layer, requests } = respondWith()
    return Effect.gen(function*() {
      const keep = yield* Keep
      const list = yield* keep.createList("Groceries", [["milk", false], ["eggs", true], ["bread", false]])

      assert.deepStrictEqual(list.items.map((item) => item.text), ["milk", "eggs", "bread"])
      assert.deepStrictEqual(list.checked.map((item) => item.text), ["eggs"])
      assert.strictEqual(String(list), "Groceries\n☐ milk\n☑ eggs\n☐ bread")
      const [milk, eggs] = list.items
      assert.strictEqual(milk!.sort - eggs!.sort, Node.List.SORT_DELTA)

      yield* keep.sync()
      assert.deepStrictEqual(
        requests[0]!.json.nodes.map((raw: any) => raw.type),
        ["LIST", "LIST_ITEM", "LIST_ITEM", "LIST_ITEM"]
      )
    }).pipe(Effect.provide(layer))
  })

  it.effect("timestamps and ids come from the Clock service", () => {
    const { layer } = respondWith()
    return Effect.gen(function*() {
      const keep = yield* Keep
      const time = DateTime.makeUnsafe("2024-06-15T14:30:00.000Z")
      yield* TestClock.setTime(DateTime.toEpochMillis(time))

      const note = yield* keep.createNote("Title")
      assert.isTrue(DateTime.Equivalence(note.timestamps.created, time))
      assert.isTrue(note.id.startsWith(`${DateTime.toEpochMillis(time).toString(16)}.`))

      yield* TestClock.adjust("1 hour")
      note.title = "Later"
      assert.strictEqual(Node.formatTimestamp(note.timestamps.updated), "2024-06-15T15:30:00.000Z")
      assert.strictEqual(note.save().timestamps.created, "2024-06-15T14:30:00.000Z")
    }).pipe(Effect.provide(layer))
  })

  it.effect("only accepts top level nodes", () => {
    const { layer } = respondWith()
    return Effect.gen(function*() {
      const keep = yield* Keep
      const error = yield* Effect.flip(keep.add(new Node.ListItem({ parentId: "elsewhere" })))
      assert.strictEqual(error._tag, "InvalidError")

      const note = new Node.Note()
      yield* keep.add(note)
      assert.deepStrictEqual(yield* keep.all, [note])
      // Adding a node is not a change by itself.
      assert.isFalse(note.dirty)
    }).pipe(Effect.provide(layer))
  })

  it.effect("finds notes by query, func, label, color and state", () => {
    const { layer } = respondWith()
    return Effect.gen(function*() {
      const keep = yield* Keep
      const titles = (nodes: ReadonlyArray<Node.TopLevelNode>) => nodes.map((node) => node.title)
      // The test clock starts at the epoch, which as a trashed time means "never".
      yield* TestClock.setTime(1_700_000_000_000)

      const shopping = yield* keep.createList("Shopping", [["milk", false]])
      const todo = yield* keep.createNote("Todo", "call the bank")
      const idea = yield* keep.createNote("Idea", "a Keep client")
      const old = yield* keep.createNote("Old", "milk the cow")
      const label = yield* keep.createLabel("errands")
      todo.labels.add(label)
      todo.color = Node.ColorValue.Red
      idea.pinned = true
      shopping.archived = true
      old.trash()

      assert.deepStrictEqual(titles(yield* keep.find()), ["Shopping", "Todo", "Idea"])
      assert.deepStrictEqual(titles(yield* keep.find({ trashed: true })), ["Old"])
      assert.deepStrictEqual(titles(yield* keep.find({ trashed: null })), ["Shopping", "Todo", "Idea", "Old"])

      assert.deepStrictEqual(titles(yield* keep.find({ query: "milk" })), ["Shopping"])
      assert.deepStrictEqual(titles(yield* keep.find({ query: "Idea" })), ["Idea"])
      assert.deepStrictEqual(titles(yield* keep.find({ query: /^to/i })), ["Todo"])
      assert.deepStrictEqual(titles(yield* keep.find({ query: /keep/gi })), ["Idea"])
      assert.deepStrictEqual(titles(yield* keep.find({ query: /keep/gi })), ["Idea"])
      assert.deepStrictEqual(titles(yield* keep.find({ func: (node) => node instanceof Node.List })), ["Shopping"])

      assert.deepStrictEqual(titles(yield* keep.find({ labels: [label] })), ["Todo"])
      assert.deepStrictEqual(titles(yield* keep.find({ labels: [label.id] })), ["Todo"])
      assert.deepStrictEqual(titles(yield* keep.find({ labels: [] })), ["Shopping", "Idea"])

      assert.deepStrictEqual(titles(yield* keep.find({ colors: [Node.ColorValue.Red, Node.ColorValue.Blue] })), ["Todo"])
      assert.deepStrictEqual(titles(yield* keep.find({ pinned: true })), ["Idea"])
      assert.deepStrictEqual(titles(yield* keep.find({ archived: true })), ["Shopping"])
      assert.deepStrictEqual(titles(yield* keep.find({ archived: false, pinned: false })), ["Todo"])
    }).pipe(Effect.provide(layer))
  })

  it.effect("gets the link to a blob's media", () => {
    const { layer, requests } = setup((request) =>
      request.method === "GET"
        ? new Response(null, { status: 302, headers: { location: "https://media.example/image" } })
        : jsonResponse(keep00)
    )
    return Effect.gen(function*() {
      const keep = yield* Keep
      yield* keep.sync()
      const blob = (yield* keep.all).flatMap((node) => node.blobs)[0]!

      assert.strictEqual(yield* keep.getMediaLink(blob), "https://media.example/image")
      assert.strictEqual(
        requests[1]!.url,
        `https://keep.google.com/media/v2/${blob.parent!.serverId}/${blob.serverId}`
      )
    }).pipe(Effect.provide(layer))
  })
})

describe("Keep labels", () => {
  it.effect("creates, finds and deletes labels", () => {
    const { layer, requests } = respondWith()
    return Effect.gen(function*() {
      const keep = yield* Keep
      // The test clock starts at the epoch, which as a deleted time means "never".
      yield* TestClock.setTime(1_700_000_000_000)
      const work = yield* keep.createLabel("Work")
      const home = yield* keep.createLabel("Home")

      assert.strictEqual((yield* Effect.flip(keep.createLabel("work")))._tag, "LabelError")
      assert.strictEqual(Option.getOrThrow(yield* keep.findLabel("WORK")), work)
      assert.strictEqual(Option.getOrThrow(yield* keep.findLabel(/^ho/i)), home)
      assert.isTrue(Option.isNone(yield* keep.findLabel("wor")))
      assert.strictEqual(Option.getOrThrow(yield* keep.getLabel(home.id)), home)
      assert.isTrue(Option.isNone(yield* keep.getLabel("missing")))

      assert.strictEqual(yield* keep.findOrCreateLabel("home"), home)
      const travel = yield* keep.findOrCreateLabel("Travel")
      assert.deepStrictEqual(yield* keep.labels, [work, home, travel])

      const note = yield* keep.createNote("Trip")
      note.labels.add(travel)
      note.labels.add(work)

      yield* keep.deleteLabel(travel.id)
      yield* keep.deleteLabel("missing")
      assert.isTrue(travel.deleted)
      assert.deepStrictEqual(note.labels.all(), [work])

      // All labels are sent when any of them changed.
      yield* keep.sync()
      const sent = requests[0]!.json.userInfo.labels
      assert.deepStrictEqual(sent.map((raw: any) => raw.name), ["Work", "Home", "Travel"])
      assert.property(sent[2].timestamps, "deleted")
      const labelIds = requests[0]!.json.nodes[0].labelIds
      assert.deepStrictEqual(labelIds.map((raw: any) => raw.labelId), [travel.id, work.id])
      assert.notStrictEqual(labelIds[0].deleted, "1970-01-01T00:00:00.000Z")
      assert.strictEqual(labelIds[1].deleted, "1970-01-01T00:00:00.000Z")
    }).pipe(Effect.provide(layer))
  })
})

describe("Keep state", () => {
  it.effect("dumps the same state as Python gkeepapi does", () => {
    const { layer } = respondWith(keep00)
    return Effect.gen(function*() {
      const keep = yield* Keep
      yield* keep.sync()
      const dump = yield* keep.dump

      const expected = normalizeTimestamps(pythonDump) as typeof pythonDump
      assert.strictEqual(dump.keep_version, expected.keep_version)
      assert.deepStrictEqual(dump.labels, expected.labels as never)
      assert.strictEqual(dump.nodes.length, expected.nodes.length)
      assert.strictEqual(unsorted.size, 13)
      for (const [index, node] of dump.nodes.entries()) {
        assert.deepStrictEqual(
          withoutRandomSort(node),
          withoutRandomSort(expected.nodes[index]!) as never,
          `node ${index} (${node.id})`
        )
      }
    }).pipe(Effect.provide(layer))
  })

  it.effect("restores a state dumped by Python gkeepapi", () => {
    const { layer, requests } = respondWith(keep01)
    return Effect.gen(function*() {
      const keep = yield* Keep
      yield* keep.restore(pythonDump)

      assert.strictEqual((yield* keep.all).length, 39)
      assert.strictEqual((yield* keep.labels).length, 3)
      assert.deepStrictEqual(yield* keep.dump, normalizeTimestamps(pythonDump) as never)

      // A sync continues from the restored version, with nothing to send.
      yield* keep.sync()
      assert.strictEqual(requests[0]!.json.targetVersion, pythonDump.keep_version)
      assert.deepStrictEqual(requests[0]!.json.nodes, [])
      assert.strictEqual((yield* keep.all).length, 40)
    }).pipe(Effect.provide(layer))
  })

  it.effect("carries unsynced changes over to the next session", () => {
    const first = respondWith(keep01)
    const second = respondWith()
    return Effect.gen(function*() {
      const state = yield* Effect.gen(function*() {
        const keep = yield* Keep
        yield* keep.sync()
        const note = (yield* keep.all)[0]!
        note.title = "Edited offline"
        const list = yield* keep.createList("New list", [["item", false]])
        list.labels.add(yield* keep.createLabel("fresh"))
        return yield* keep.dump
      }).pipe(Effect.provide(first.layer))

      // The state is plain JSON.
      const stored: unknown = JSON.parse(JSON.stringify(state))

      yield* Effect.gen(function*() {
        const keep = yield* Keep
        yield* keep.restore(stored)
        assert.deepStrictEqual((yield* keep.all).map((node) => node.title), ["Edited offline", "New list"])
        assert.deepStrictEqual(yield* keep.dump, state)

        const list = (yield* keep.all)[1] as Node.List
        assert.deepStrictEqual(list.items.map((item) => item.text), ["item"])
        assert.deepStrictEqual(list.labels.all().map((label) => label.name), ["fresh"])

        yield* keep.sync()
        const request = second.requests[0]!.json
        assert.strictEqual(request.targetVersion, keep01.toVersion)
        assert.deepStrictEqual(
          request.nodes.map((raw: any) => `${raw.type}:${raw.title ?? raw.text}`),
          ["NOTE:Edited offline", "LIST:New list", "LIST_ITEM:item"]
        )
        assert.deepStrictEqual(request.userInfo.labels.map((raw: any) => raw.name), ["fresh"])
      }).pipe(Effect.provide(second.layer))
    })
  })

  it.effect("rejects a state that is not one", () => {
    const { layer } = respondWith()
    return Effect.gen(function*() {
      const keep = yield* Keep
      assert.strictEqual((yield* Effect.flip(keep.restore({ nodes: "nope" })))._tag, "ParseError")
      const node = { ...keep01.nodes[0], timestamps: { created: "yesterday" } }
      assert.strictEqual(
        (yield* Effect.flip(keep.restore({ keep_version: null, labels: [], nodes: [node] })))._tag,
        "ParseError"
      )

      // A failed restore leaves an empty state behind, not a half loaded one.
      const state = { keep_version: "v1", labels: [], nodes: [...keep01.nodes, { ...node, id: "y" }] }
      assert.strictEqual((yield* Effect.flip(keep.restore(state)))._tag, "ParseError")
      assert.deepStrictEqual(yield* keep.dump, { keep_version: null, labels: [], nodes: [] })
    }).pipe(Effect.provide(layer))
  })
})
