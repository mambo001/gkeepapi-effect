/**
 * Checks the port against the real thing: the same edits are made here and
 * with Python gkeepapi (see test/fixtures/python/changes.py), and both must
 * then send the same request and end up with the same state.
 */
import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer, Option } from "effect"
import { TestClock } from "effect/testing"
import { Keep } from "../src/Keep.ts"
import * as Node from "../src/Node.ts"
import keep00 from "./fixtures/keep-00.json" with { type: "json" }
import python from "./fixtures/keep-00.python-changes.json" with { type: "json" }
import { fakeAuth, jsonResponse, mockHttp } from "./utils.ts"

const knownIds = new Set([
  ...keep00.nodes.map((node) => node.id),
  ...keep00.userInfo.labels.map((label) => label.mainId)
])

/** New nodes whose sort value is random in both libraries. */
const randomlySorted = new Set(["Brand new", "Groceries", "body", "milk", "eggs"])

/** The server sends no sort value for most blobs, so those are random as well. */
const unsorted = new Set(keep00.nodes.filter((node) => !("sortValue" in node)).map((node) => node.id))

/**
 * Removes what legitimately differs between two runs: the ids of new nodes
 * and labels, the current time, random sort values, and the session id.
 */
const normalize = (output: { readonly request: any; readonly dump: any }): any => {
  const names = new Map<string, string>()
  for (const node of output.request.nodes) {
    if (!knownIds.has(node.id)) {
      names.set(node.id, `NEW-${names.size}`)
    }
  }
  for (const label of output.request.userInfo.labels) {
    if (!knownIds.has(label.mainId)) {
      names.set(label.mainId, `NEW-${names.size}`)
    }
  }

  let json = JSON.stringify(output)
  for (const [id, name] of names) {
    json = json.split(id).join(name)
  }
  json = json
    // Anything that happened after the fixture was recorded happened now.
    .replace(/"20(2[5-9]|[3-9]\d)-\d\d-\d\dT\d\d:\d\d:\d\d\.\d+Z"/g, '"NOW"')
    // Python writes microseconds where this library writes milliseconds.
    .replace(/(\.\d{3})\d{3}Z"/g, '$1Z"')

  const normalized = JSON.parse(json)
  normalized.request.requestHeader.clientSessionId = "SESSION"
  for (const node of [...normalized.request.nodes, ...normalized.dump.nodes]) {
    const isNew = String(node.id).startsWith("NEW-")
    if (unsorted.has(node.id) || (isNew && randomlySorted.has(node.title ?? node.text))) {
      node.sortValue = "RANDOM"
    }
  }
  return normalized
}

describe("parity with Python gkeepapi", () => {
  it.effect("sends the same changes as Python gkeepapi does", () => {
    const http = mockHttp((_, index) =>
      jsonResponse(index === 0 ? keep00 : { toVersion: "v-next", nodes: [], truncated: false })
    )
    return Effect.gen(function*() {
      yield* TestClock.setTime(Date.UTC(2026, 11, 27, 12))
      const keep = yield* Keep
      yield* keep.sync()

      const everything = yield* keep.all
      const notes = everything.filter((node) => node instanceof Node.Note)
      const lists = everything.filter((node) => node instanceof Node.List)
      const longLists = lists.filter((node) => node.items.length >= 3)
      const labelled = everything.find((node) => node.labels.length > 0)!
      const shared = everything.find((node) => node.collaborators.length > 0)!
      const categorized = everything.find((node) => node.annotations.category !== undefined)!
      const linked = everything.find((node) => node.annotations.links.length > 0)!
      const trashed = yield* keep.find({ trashed: true })
      const xxx = Option.getOrThrow(yield* keep.findLabel("xxx"))
      const yyy = Option.getOrThrow(yield* keep.findLabel("yyy"))
      const zzz = Option.getOrThrow(yield* keep.findLabel("zzz"))
      assert.deepStrictEqual(
        { notes: notes.length, lists: lists.length, longLists: longLists.length, trashed: trashed.length },
        python.counts
      )

      // Notes.
      const [n0, n1, n2, n3] = notes as [Node.Note, Node.Note, Node.Note, Node.Note]
      n0.title = "Changed title"
      n0.text = "Changed text"
      n1.color = Node.ColorValue.Red
      n1.pinned = true
      n1.archived = true
      n2.trash()
      n3.delete()
      trashed[0]!.untrash()

      // Lists.
      const [l0, l1, l2] = longLists as [Node.List, Node.List, Node.List]
      let items = l0.items
      items[0]!.checked = true
      items[1]!.text = "edited"
      items[2]!.delete()
      l0.add("new item", false, 12345)
      l0.add("at the top", true, Node.NewListItemPlacementValue.Top)
      l0.add("at the bottom", false, Node.NewListItemPlacementValue.Bottom)
      items = l1.items
      items[0]!.indent(items[1]!)
      items = l2.items
      items[0]!.indent(items[1]!)
      items[0]!.indent(items[2]!)
      items[0]!.dedent(items[1]!)
      items[2]!.checked = true
      items[2]!.checked = false
      l1.settings.checkedListItemsPolicy = Node.CheckedListItemsPolicyValue.Default
      l1.title = "Renamed list"

      // Labels.
      n0.labels.add(xxx)
      labelled.labels.remove(zzz)
      const fresh = yield* keep.createLabel("fresh")
      n2.labels.add(fresh)
      yield* keep.deleteLabel(yyy.id)
      xxx.name = "renamed"

      // Collaborators.
      n1.collaborators.add("new@example.com")
      shared.collaborators.remove("other@example.com")

      // Annotations.
      categorized.annotations.category = Node.CategoryValue.Books
      linked.annotations.links[0]!.title = "New link title"

      // New nodes.
      const created = yield* keep.createNote("Brand new", "body")
      created.color = Node.ColorValue.Teal
      const groceries = yield* keep.createList("Groceries", [["milk", false], ["eggs", true]])
      groceries.items[0]!.indent(groceries.items[1]!)

      yield* keep.sync()

      const actual = normalize({ request: http.requests[1]!.json, dump: yield* keep.dump })
      const expected = normalize(python)

      // Node by node first, so that a difference is reported for the node it is in.
      const describeNode = (node: any) => `${node.type} ${node.id} (${node.title ?? node.text})`
      assert.deepStrictEqual(actual.request.nodes.map(describeNode), expected.request.nodes.map(describeNode))
      for (const [index, node] of actual.request.nodes.entries()) {
        assert.deepStrictEqual(node, expected.request.nodes[index], `sent ${describeNode(node)}`)
      }
      assert.deepStrictEqual(actual.request, expected.request)

      assert.deepStrictEqual(actual.dump.nodes.map(describeNode), expected.dump.nodes.map(describeNode))
      for (const [index, node] of actual.dump.nodes.entries()) {
        assert.deepStrictEqual(node, expected.dump.nodes[index], `dumped ${describeNode(node)}`)
      }
      assert.deepStrictEqual(actual.dump, expected.dump)
    }).pipe(Effect.provide(Keep.layer.pipe(Layer.provide(Layer.mergeAll(fakeAuth().layer, http.layer)))))
  })
})
