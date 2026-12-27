// A port of gkeepapi's test/test_nodes.py, plus tests for what this port adds.
import { assert, describe, it } from "@effect/vitest"
import { DateTime, Effect, Option, Order } from "effect"
import * as Node from "../src/Node.ts"

const TZ = Node.EPOCH
const after = (millis: number) => DateTime.makeUnsafe(millis)

/** An env whose clock advances by one millisecond on every read. */
const tickingEnv = (): Node.NodeEnv => {
  let now = 1_600_000_000_000
  return { now: () => now++, random: Math.random }
}

interface Loadable extends Node.Element {
  load(raw: unknown): Effect.Effect<void, unknown>
}

/** Constructs an empty object and clones it from the serialized representation. */
const generateSaveLoad = (make: () => Loadable) =>
  Effect.gen(function*() {
    const a = make()
    const b = make()
    yield* b.load(a.save())
    return [a.save(), b.save()] as const
  })

const assertSaveLoad = (make: () => Loadable) =>
  Effect.map(generateSaveLoad(make), ([a, b]) => assert.deepStrictEqual(a, b))

const cleanNode = <E extends Node.Element>(n: E): E => {
  n.save()
  if (n instanceof Node.Node) {
    for (const child of n.children) {
      child.save()
    }
  }
  assert.isFalse(n.dirty)
  return n
}

describe("Annotation", () => {
  it.effect("save and load", () =>
    Effect.gen(function*() {
      yield* assertSaveLoad(() => new Node.WebLink())
      yield* assertSaveLoad(() => new Node.Category({ category: Node.CategoryValue.Books }))
      yield* assertSaveLoad(() => new Node.TaskAssist())
    }))

  it("weblink fields", () => {
    const n = new Node.WebLink()

    cleanNode(n)
    assert.isUndefined(n.title)
    assert.strictEqual(n.url, "")
    assert.isUndefined(n.imageUrl)
    assert.strictEqual(n.provenanceUrl, "")
    assert.isUndefined(n.description)

    cleanNode(n)
    n.title = "Title"
    assert.isTrue(n.dirty)
    assert.strictEqual(n.title, "Title")

    cleanNode(n)
    n.url = "https://url.url"
    assert.isTrue(n.dirty)
    assert.strictEqual(n.url, "https://url.url")

    cleanNode(n)
    n.imageUrl = "https://img.url"
    assert.isTrue(n.dirty)
    assert.strictEqual(n.imageUrl, "https://img.url")

    cleanNode(n)
    n.provenanceUrl = "https://provenance.url"
    assert.isTrue(n.dirty)
    assert.strictEqual(n.provenanceUrl, "https://provenance.url")

    cleanNode(n)
    n.description = "Description"
    assert.isTrue(n.dirty)
    assert.strictEqual(n.description, "Description")
  })

  it("category fields", () => {
    const n = new Node.Category({ category: Node.CategoryValue.TV })

    cleanNode(n)
    n.category = Node.CategoryValue.Books
    assert.isTrue(n.dirty)
    assert.strictEqual(n.category, Node.CategoryValue.Books)
  })

  it("taskassist fields", () => {
    const n = new Node.TaskAssist()

    cleanNode(n)
    n.suggest = "UNKNOWN"
    assert.isTrue(n.dirty)
    assert.strictEqual(n.suggest, "UNKNOWN")
  })

  it.effect("a weblink without a url fails to load", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(new Node.WebLink().load({ webLink: { title: "x" } }))
      assert.strictEqual(error._tag, "ParseError")
    }))
})

describe("Context", () => {
  it.effect("save and load", () => assertSaveLoad(() => new Node.Context()))

  it.effect("subannotations", () =>
    Effect.gen(function*() {
      const n = new Node.Context()

      const sub = new Node.WebLink()
      sub.id = undefined
      sub.url = "https://url.url"

      n.entries.set("x", sub)
      assert.isTrue(n.dirty)
      assert.deepStrictEqual(n.all(), [sub])

      const data = n.save()
      // Saving cleans the nested annotations too, which gkeepapi does not do.
      assert.isFalse(n.dirty)
      yield* n.load(data)
      assert.strictEqual(n.all().length, 1)
      assert.instanceOf(n.all()[0], Node.WebLink)
    }))
})

describe("NodeAnnotations", () => {
  it.effect("save and load", () => assertSaveLoad(() => new Node.NodeAnnotations()))

  it("fields", () => {
    const n = new Node.NodeAnnotations()

    cleanNode(n)
    n.category = undefined
    assert.isTrue(n.dirty)
    assert.isUndefined(n.category)

    let sub: Node.Annotation = new Node.Category({ category: Node.CategoryValue.Books })
    cleanNode(sub)

    cleanNode(n)
    n.append(sub)
    assert.isTrue(n.dirty)
    assert.strictEqual(n.category, Node.CategoryValue.Books)

    cleanNode(n)
    ;(sub as Node.Category).category = Node.CategoryValue.TV
    assert.isTrue(n.dirty)
    assert.strictEqual(n.category, Node.CategoryValue.TV)

    cleanNode(n)
    n.remove(sub)
    assert.isTrue(n.dirty)

    assert.deepStrictEqual(n.links, [])

    sub = new Node.WebLink()
    cleanNode(sub)

    cleanNode(n)
    n.append(sub)
    assert.isTrue(n.dirty)
    assert.deepStrictEqual(n.links, [sub as Node.WebLink])
    assert.strictEqual(n.length, 1)
  })

  it("setting the category creates, updates and removes the annotation", () => {
    const n = new Node.NodeAnnotations()
    n.category = Node.CategoryValue.Food
    assert.strictEqual(n.length, 1)
    n.category = Node.CategoryValue.Music
    assert.strictEqual(n.length, 1)
    assert.strictEqual(n.category, Node.CategoryValue.Music)
    n.category = undefined
    assert.strictEqual(n.length, 0)
  })

  it.effect("keeps annotations it does not understand", () =>
    Effect.gen(function*() {
      const future = { id: "a1", deleted: "1970-01-01T00:00:00.000Z", somethingNew: { value: 1 } }
      const malformed = { id: "a2", webLink: { title: "no url" } }
      const n = new Node.NodeAnnotations()
      yield* n.load({ kind: "notes#annotationsGroup", annotations: [future, malformed] })

      assert.strictEqual(n.length, 2)
      assert.isTrue(n.all().every((annotation) => annotation instanceof Node.UnknownAnnotation))
      assert.deepStrictEqual(n.save().annotations, [future, malformed])
    }))

  it.effect("loads the annotation kinds the server sends", () =>
    Effect.gen(function*() {
      const n = new Node.NodeAnnotations()
      yield* n.load({
        kind: "notes#annotationsGroup",
        annotations: [
          {
            id: "1",
            deleted: "1970-01-01T00:00:00.000Z",
            context: {
              webLink: { kind: "notes#webLink", url: "https://a", title: "A", provenanceUrl: "https://a" }
            }
          },
          { id: "2", taskAssist: { suggestType: "GROCERY_ITEM" } },
          { id: "3", topicCategory: { category: "MOVIES" } },
          { id: "4", webLink: { url: "https://b", provenanceUrl: "https://b" } }
        ]
      })
      const [context, taskAssist, category, link] = n.all()
      assert.instanceOf(context, Node.Context)
      assert.instanceOf((context as Node.Context).all()[0], Node.WebLink)
      assert.strictEqual((taskAssist as Node.TaskAssist).suggest, Node.SuggestValue.GroceryItem)
      assert.strictEqual((category as Node.Category).category, Node.CategoryValue.Movies)
      assert.strictEqual(n.category, Node.CategoryValue.Movies)
      assert.deepStrictEqual(n.links, [link as Node.WebLink])
    }))
})

describe("NodeTimestamps", () => {
  it.effect("save and load", () => assertSaveLoad(() => new Node.NodeTimestamps()))

  it("fields", () => {
    const n = new Node.NodeTimestamps({ createTime: TZ })

    cleanNode(n)
    n.created = TZ
    assert.isTrue(n.dirty)
    assert.strictEqual(n.created, TZ)

    cleanNode(n)
    n.deleted = TZ
    assert.isTrue(n.dirty)
    assert.strictEqual(n.deleted, TZ)

    cleanNode(n)
    n.trashed = TZ
    assert.isTrue(n.dirty)
    assert.strictEqual(n.trashed, TZ)

    cleanNode(n)
    n.updated = TZ
    assert.isTrue(n.dirty)
    assert.strictEqual(n.updated, TZ)

    cleanNode(n)
    n.edited = TZ
    assert.isTrue(n.dirty)
    assert.strictEqual(n.edited, TZ)
  })

  it.effect("reads the server's milliseconds and Python's microseconds alike", () =>
    Effect.gen(function*() {
      const n = new Node.NodeTimestamps()
      yield* n.load({ created: "2020-02-27T04:14:18.261Z", updated: "2020-02-27T04:14:18.382123Z" })
      assert.strictEqual(DateTime.toEpochMillis(n.created), Date.UTC(2020, 1, 27, 4, 14, 18, 261))
      assert.strictEqual(n.save().updated, "2020-02-27T04:14:18.382Z")
      assert.isUndefined(n.edited)
      assert.isUndefined(n.trashed)
    }))

  it.effect("rejects a malformed timestamp", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(new Node.NodeTimestamps().load({ updated: "yesterday" }))
      assert.strictEqual(error._tag, "ParseError")
      assert.deepStrictEqual(error.raw, { updated: "yesterday" })
    }))
})

describe("NodeSettings", () => {
  it.effect("save and load", () => assertSaveLoad(() => new Node.NodeSettings()))

  it("fields", () => {
    const n = new Node.NodeSettings()

    cleanNode(n)
    n.newListItemPlacement = Node.NewListItemPlacementValue.Bottom
    assert.isTrue(n.dirty)
    assert.strictEqual(n.newListItemPlacement, Node.NewListItemPlacementValue.Bottom)

    cleanNode(n)
    n.graveyardState = Node.GraveyardStateValue.Collapsed
    assert.isTrue(n.dirty)
    assert.strictEqual(n.graveyardState, Node.GraveyardStateValue.Collapsed)

    cleanNode(n)
    n.checkedListItemsPolicy = Node.CheckedListItemsPolicyValue.Graveyard
    assert.isTrue(n.dirty)
    assert.strictEqual(n.checkedListItemsPolicy, Node.CheckedListItemsPolicyValue.Graveyard)
  })
})

describe("NodeLabels", () => {
  it.effect("save and load", () => assertSaveLoad(() => new Node.NodeLabels()))

  it("fields", () => {
    const n = new Node.NodeLabels()

    const sub = new Node.Label()
    sub.name = "Label"
    cleanNode(sub)

    cleanNode(n)
    n.add(sub)
    assert.isTrue(n.dirty)
    assert.strictEqual(n.get(sub.id), sub)
    assert.deepStrictEqual(n.all(), [sub])
    assert.strictEqual(n.length, 1)

    cleanNode(n)
    n.remove(sub)
    assert.isTrue(n.dirty)
    assert.deepStrictEqual(n.all(), [])
  })

  it("a removed label is saved with a deletion time", () => {
    const n = new Node.NodeLabels()
    const kept = new Node.Label()
    const removed = new Node.Label()
    n.add(kept)
    n.add(removed)
    n.remove(removed)

    const saved = n.save()
    assert.deepStrictEqual(saved[0], { labelId: kept.id, deleted: "1970-01-01T00:00:00.000Z" })
    assert.notStrictEqual((saved[1] as { deleted: string }).deleted, "1970-01-01T00:00:00.000Z")
  })

  it.effect("the dirty flag round-trips through a dump", () =>
    Effect.gen(function*() {
      const n = new Node.NodeLabels()
      n.add(new Node.Label())
      const dumped = n.save(false)
      assert.strictEqual(dumped.at(-1), true)

      const restored = new Node.NodeLabels()
      yield* restored.load(dumped)
      assert.isTrue(restored.dirty)
      assert.strictEqual(restored.length, 1)
    }))
})

describe("Node", () => {
  it.effect("save and load", () =>
    Effect.gen(function*() {
      yield* assertSaveLoad(() => new Node.Node({ type: Node.NodeType.Note }))
      yield* assertSaveLoad(() => new Node.TopLevelNode({ type: Node.NodeType.Note }))
      yield* assertSaveLoad(() => new Node.Note())
      yield* assertSaveLoad(() => new Node.List())
      yield* assertSaveLoad(() => new Node.ListItem())
      yield* assertSaveLoad(() => new Node.Blob())
    }))

  it("fields", () => {
    const n = new Node.Node({ type: Node.NodeType.Note })

    cleanNode(n)
    n.timestamps.created = TZ
    assert.isTrue(n.dirty)
    assert.strictEqual(n.timestamps.created, TZ)

    cleanNode(n)
    n.sort = 1
    assert.isTrue(n.dirty)
    assert.strictEqual(n.sort, 1)

    cleanNode(n)
    n.text = "Text"
    assert.isTrue(n.dirty)
    assert.strictEqual(n.text, "Text")

    cleanNode(n)
    n.settings.newListItemPlacement = Node.NewListItemPlacementValue.Bottom
    assert.isTrue(n.dirty)
    assert.strictEqual(n.settings.newListItemPlacement, Node.NewListItemPlacementValue.Bottom)

    cleanNode(n)
    n.annotations.category = undefined
    assert.isTrue(n.dirty)
    assert.isUndefined(n.annotations.category)

    const sub = new Node.ListItem()
    cleanNode(sub)

    cleanNode(n)
    n.append(sub)
    assert.isTrue(n.dirty)

    cleanNode(n)
    sub.text = "Text"
    assert.isTrue(n.dirty)

    cleanNode(n)
    sub.delete()
    assert.isTrue(n.dirty)
  })

  it("delete", () => {
    const n = new Node.Node({ type: Node.NodeType.Note })
    cleanNode(n)

    n.delete()
    assert.isDefined(n.timestamps.deleted)
    assert.isTrue(n.deleted)
    assert.isTrue(n.dirty)
  })

  it("append and remove maintain the parent link", () => {
    const parent = new Node.Note()
    const child = new Node.ListItem({ parentId: parent.id })
    assert.strictEqual(parent.append(child), child)
    assert.strictEqual(child.parent, parent)
    assert.strictEqual(parent.get(child.id), child)

    parent.remove(child)
    assert.isUndefined(child.parent)
    assert.isUndefined(parent.get(child.id))
  })

  it("ids follow gkeepapi's formats", () => {
    assert.match(new Node.Note().id, /^[0-9a-f]+\.[0-9a-f]{16}$/)
    assert.match(new Node.Label().id, /^tag\.[a-z0-9]{12}\.[0-9a-f]+$/)
    assert.match(new Node.WebLink().id ?? "", /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    const sort = new Node.Note().sort
    assert.isTrue(sort >= 1000000000 && sort <= 9999999999)
  })

  it("a new node is not sent with a base version", () => {
    const n = new Node.Note()
    assert.isTrue(n.isNew)
    assert.notProperty(n.save(), "baseVersion")
    assert.notProperty(n.save(), "serverId")
  })
})

describe("Root", () => {
  it("is never dirty", () => {
    const r = new Node.Root()
    r.append(new Node.Note())
    assert.isFalse(r.dirty)
    assert.strictEqual(r.id, Node.Root.ID)
  })
})

class TestElement extends Node.TimestampedElement {
  constructor() {
    super({ createTime: TZ })
  }
  save(clean = true) {
    this.saveDirty(clean)
    return this.timestamps.save(clean)
  }
}

describe("TimestampedElement", () => {
  it("touch", () => {
    const n = new TestElement()
    n.touch()
    assert.isTrue(n.dirty)
    assert.isTrue(DateTime.isGreaterThan(n.timestamps.updated, TZ))
    assert.isTrue(DateTime.Equivalence(n.timestamps.edited!, TZ))

    n.touch(true)
    assert.isTrue(DateTime.isGreaterThan(n.timestamps.updated, TZ))
    assert.isTrue(DateTime.isGreaterThan(n.timestamps.edited!, TZ))
  })

  it("deleted", () => {
    const n = new TestElement()
    assert.isFalse(n.deleted)

    n.timestamps.deleted = undefined
    assert.isFalse(n.deleted)

    n.timestamps.deleted = TZ
    assert.isFalse(n.deleted)

    n.timestamps.deleted = after(1000)
    assert.isTrue(n.deleted)
  })

  it("trashed", () => {
    const n = new TestElement()
    assert.isFalse(n.trashed)

    n.timestamps.trashed = undefined
    assert.isFalse(n.trashed)

    n.timestamps.trashed = TZ
    assert.isFalse(n.trashed)

    n.timestamps.trashed = after(1000)
    assert.isTrue(n.trashed)
  })

  it("trash", () => {
    const n = new TestElement()

    cleanNode(n)
    n.trash()

    assert.isTrue(n.trashed)
    assert.isTrue(n.timestamps.dirty)
    assert.isTrue(DateTime.isGreaterThan(n.timestamps.trashed!, TZ))

    cleanNode(n)
    n.untrash()

    assert.isTrue(n.timestamps.dirty)
    assert.isFalse(n.trashed)
  })

  it("delete", () => {
    const n = new TestElement()

    cleanNode(n)
    n.delete()

    assert.isTrue(n.timestamps.dirty)
    assert.isTrue(DateTime.isGreaterThan(n.timestamps.deleted!, TZ))

    cleanNode(n)
    n.undelete()

    assert.isTrue(n.timestamps.dirty)
    assert.isUndefined(n.timestamps.deleted)
  })
})

describe("TopLevelNode", () => {
  it("fields", () => {
    const n = new Node.TopLevelNode({ type: Node.NodeType.Note })

    cleanNode(n)
    n.color = Node.ColorValue.White
    assert.isTrue(n.dirty)
    assert.strictEqual(n.color, Node.ColorValue.White)

    cleanNode(n)
    n.archived = true
    assert.isTrue(n.dirty)
    assert.isTrue(n.archived)

    cleanNode(n)
    n.pinned = true
    assert.isTrue(n.dirty)
    assert.isTrue(n.pinned)

    cleanNode(n)
    n.title = "Title"
    assert.isTrue(n.dirty)
    assert.strictEqual(n.title, "Title")

    const l = new Node.Label()
    l.name = "x"
    cleanNode(l)

    cleanNode(n)
    n.labels.add(l)
    assert.isTrue(n.dirty)

    const b = new Node.Blob()
    cleanNode(b)

    cleanNode(n)
    n.append(b)
    assert.deepStrictEqual(n.blobs, [b])

    cleanNode(n)
    n.labels.remove(l)
    assert.isTrue(n.dirty)
  })

  it.effect("a moved node is not sent with a base version", () =>
    Effect.gen(function*() {
      const n = new Node.Note()
      const raw = { ...n.save(), baseVersion: "3", serverId: "s1" }
      yield* n.load(raw)
      assert.strictEqual(n.save().baseVersion, "3")
      assert.isFalse(n.isNew)

      yield* n.load({ ...raw, moved: "1" })
      assert.notProperty(n.save(), "baseVersion")
    }))
})

describe("Note", () => {
  it("fields", () => {
    const n = new Node.Note({ id: "3" })

    cleanNode(n)
    n.text = "Text"
    assert.isTrue(n.dirty)
    assert.strictEqual(n.text, "Text")

    assert.strictEqual(n.url, "https://keep.google.com/u/0/#NOTE/3")
  })

  it("str", () => {
    const n = new Node.Note()

    assert.strictEqual(n.text, "")

    n.title = "Title"
    n.text = "Test"
    assert.strictEqual(String(n), "Title\nTest")
    assert.strictEqual(n.text, "Test")
  })

  it("stores its text in a single child list item", () => {
    const n = new Node.Note()
    n.text = "one"
    n.text = "two"
    assert.strictEqual(n.children.length, 1)
    const child = n.children[0]
    assert.instanceOf(child, Node.ListItem)
    assert.strictEqual(child?.text, "two")
    assert.strictEqual(child?.parentId, n.id)
  })
})

describe("List", () => {
  it("fields", () => {
    const n = new Node.List()

    cleanNode(n)
    const subA = n.add("Text", false, 1)
    const subB = n.add("Text", true, 2)
    assert.isTrue(n.dirty)

    assert.deepStrictEqual(n.checked, [subB])
    assert.deepStrictEqual(n.unchecked, [subA])
  })

  it.effect("indent", () =>
    Effect.gen(function*() {
      const n = new Node.List()

      cleanNode(n)
      const subA = new Node.ListItem()
      cleanNode(subA)

      const subB = n.add("Test")
      cleanNode(subB)

      const error = yield* Effect.flip(subA.add("Test"))
      assert.strictEqual(error._tag, "InvalidError")

      const subC = yield* subB.add("Test")
      assert.instanceOf(subC, Node.ListItem)
      assert.isTrue(subC.indented)
      assert.strictEqual(subC.superListItemId, subB.id)
      assert.deepStrictEqual(subB.subitems, [subC])

      // An item with subitems cannot be indented itself.
      cleanNode(subB)
      subA.indent(subB)
      assert.isFalse(subB.dirty)

      cleanNode(subB)
      subA.dedent(subB)
      assert.isFalse(subB.dirty)

      cleanNode(subC)
      subB.dedent(subC)
      assert.isTrue(subC.dirty)
      assert.strictEqual(subC.superListItemId, "")
      assert.isFalse(subC.indented)
    }))

  it.effect("sort items", () =>
    Effect.gen(function*() {
      let n = new Node.List()

      const subA = n.add("a", false, 3)
      const subB = n.add("b", false, 0)
      const subC = n.add("c", false, 5)
      const subD = n.add("d", false, 1)
      const subE = n.add("e", false, 2)
      const subF = n.add("f", false, 4)

      n.sortItems()

      assert.deepStrictEqual(n.items.map((item) => item.id), [subA, subB, subC, subD, subE, subF].map((i) => i.id))

      n = new Node.List()

      const a = n.add("a", false, 3)
      const ba = yield* a.add("ba", false, 3)
      const aa = yield* a.add("aa", false, 2)
      const b = n.add("b", false, 4)
      const bd = yield* b.add("bd", false, 4)
      const bc = yield* b.add("bc", false, 3)

      n.sortItems()

      assert.deepStrictEqual(n.items.map((item) => item.id), [a, aa, ba, b, bc, bd].map((i) => i.id))

      n = new Node.List({ env: tickingEnv() })

      const time1 = n.add("test1")
      const time2 = n.add("test2")
      const time3 = n.add("test3")

      const byCreated = Order.mapInput(DateTime.Order, (item: Node.ListItem) => item.timestamps.created)
      n.sortItems(Order.flip(byCreated))

      assert.deepStrictEqual(n.items.map((item) => item.id), [time3, time2, time1].map((i) => i.id))
    }))

  it("str", () => {
    const n = new Node.List()

    n.title = "Title"
    n.add("a", false, 0)
    n.add("b", false, 0)
    const subC = n.add("c", false, 1)
    const subD = n.add("d", false, 2)
    const subE = n.add("e", false, 3)
    const subF = n.add("f", false, 4)
    n.add("g", false, Node.NewListItemPlacementValue.Bottom)

    subC.indent(subD)
    subF.indent(subE)

    const text = "☐ f\n  ☐ e\n☐ c\n  ☐ d\n☐ a\n☐ b\n☐ g"
    assert.strictEqual(String(n), `Title\n${text}`)
    assert.strictEqual(n.text, text)
  })

  it("placement policies put a new item above or below the others", () => {
    const n = new Node.List()
    n.add("middle", false, 100)
    const top = n.add("top", false, Node.NewListItemPlacementValue.Top)
    const bottom = n.add("bottom", false, Node.NewListItemPlacementValue.Bottom)

    assert.strictEqual(top.sort, 100 + Node.List.SORT_DELTA)
    assert.strictEqual(bottom.sort, 100 - Node.List.SORT_DELTA)
    assert.deepStrictEqual(n.items.map((item) => item.text), ["top", "middle", "bottom"])
  })

  it("deleted items are left out", () => {
    const n = new Node.List()
    const kept = n.add("kept")
    n.add("gone").delete()
    assert.deepStrictEqual(n.items, [kept])
  })
})

describe("ListItem", () => {
  it("fields", () => {
    const n = new Node.ListItem()

    cleanNode(n)
    n.text = "Text"
    assert.isTrue(n.dirty)
    assert.strictEqual(n.text, "Text")

    cleanNode(n)
    n.checked = false
    assert.isTrue(n.dirty)
    assert.isFalse(n.checked)
  })

  it("str", () => {
    const n = new Node.ListItem()
    n.text = "milk"
    assert.strictEqual(String(n), "☐ milk")
    n.checked = true
    assert.strictEqual(String(n), "☑ milk")
  })
})

describe("NodeCollaborators", () => {
  it.effect("save and load", () =>
    Effect.gen(function*() {
      const a = new Node.NodeCollaborators()
      const b = new Node.NodeCollaborators()
      yield* b.load(...a.save())
      assert.deepStrictEqual(a.save(), b.save())
    }))

  it("fields", () => {
    const n = new Node.TopLevelNode({ type: Node.NodeType.Note })

    cleanNode(n)
    n.collaborators.add("user@google.com")
    assert.isTrue(n.dirty)
    assert.strictEqual(n.collaborators.length, 1)

    cleanNode(n)
    n.collaborators.remove("user@google.com")
    assert.isTrue(n.dirty)
  })

  it.effect("removing an existing collaborator becomes a share request", () =>
    Effect.gen(function*() {
      const n = new Node.NodeCollaborators()
      yield* n.load(
        [{ email: "owner@example.com", role: "O" }, { email: "friend@example.com", role: "W" }],
        []
      )
      n.add("new@example.com")
      n.remove("friend@example.com")

      assert.deepStrictEqual(n.all(), ["owner@example.com", "new@example.com"])
      const [collaborators, requests] = n.save()
      assert.deepStrictEqual(collaborators, [{ email: "owner@example.com", role: "O", auxiliary_type: "None" }])
      assert.deepStrictEqual(requests, [
        { email: "friend@example.com", type: "RM" },
        { email: "new@example.com", type: "WR" }
      ])
    }))

  it.effect("survives a dump and restore", () =>
    Effect.gen(function*() {
      const n = new Node.Note()
      yield* n.load({ ...n.save(), roleInfo: [{ email: "owner@example.com", role: "O", type: "USER" }] })

      const restored = new Node.Note()
      yield* restored.load(n.save(false))
      assert.deepStrictEqual(restored.collaborators.all(), ["owner@example.com"])
    }))
})

describe("Blob", () => {
  it.effect("save and load", () =>
    Effect.gen(function*() {
      yield* assertSaveLoad(() => new Node.NodeImage())
      yield* assertSaveLoad(() => new Node.NodeDrawing())
      yield* assertSaveLoad(() => new Node.NodeAudio())
    }))

  it.effect("loads the descriptor by its type", () =>
    Effect.gen(function*() {
      const template = new Node.Blob().save()

      const image = new Node.Blob()
      yield* image.load({
        ...template,
        blob: { kind: "notes#blob", type: "IMAGE", mimetype: "image/png", width: 640, height: 480, byte_size: "1234" }
      })
      assert.instanceOf(image.blob, Node.NodeImage)
      const descriptor = image.blob as Node.NodeImage
      assert.strictEqual(descriptor.width, 640)
      assert.strictEqual(descriptor.byteSize, 1234)
      assert.strictEqual(descriptor.mimetype, "image/png")
      // What the server sent is written back unchanged.
      assert.strictEqual(image.save().blob?.type, "IMAGE")
      assert.strictEqual((image.save().blob as { byte_size: unknown }).byte_size, "1234")

      const drawing = new Node.Blob()
      yield* drawing.load({
        ...template,
        blob: {
          type: "DRAWING",
          drawingInfo: { drawingId: "d1", snapshotData: { type: "IMAGE", extracted_text: "hello" } }
        }
      })
      assert.instanceOf(drawing.blob, Node.NodeDrawing)
      assert.strictEqual((drawing.blob as Node.NodeDrawing).extractedText, "hello")
      assert.strictEqual((drawing.blob as Node.NodeDrawing).drawingInfo?.drawingId, "d1")

      const unknown = new Node.Blob()
      yield* unknown.load({ ...template, blob: { type: "HOLOGRAM" } })
      assert.isUndefined(unknown.blob)

      const empty = new Node.Blob()
      yield* empty.load(template)
      assert.isUndefined(empty.blob)
    }))

  it("groups a note's blobs by kind", () => {
    const n = new Node.Note()
    const image = new Node.Blob({ parentId: n.id })
    image.blob = new Node.NodeImage()
    const audio = new Node.Blob({ parentId: n.id })
    audio.blob = new Node.NodeAudio()
    const drawing = new Node.Blob({ parentId: n.id })
    drawing.blob = new Node.NodeDrawing()
    n.append(image)
    n.append(audio)
    n.append(drawing)

    assert.deepStrictEqual(n.blobs, [image, audio, drawing])
    assert.deepStrictEqual(n.images, [image])
    assert.deepStrictEqual(n.audio, [audio])
    assert.deepStrictEqual(n.drawings, [drawing])
  })
})

describe("Label", () => {
  it.effect("save and load", () => assertSaveLoad(() => new Node.Label()))

  it("fields", () => {
    const n = new Node.Label()

    cleanNode(n)
    n.name = "name"
    assert.isTrue(n.dirty)
    assert.strictEqual(n.name, "name")
    assert.strictEqual(String(n), "name")

    cleanNode(n)
    n.merged = TZ
    assert.isTrue(n.dirty)
    assert.strictEqual(n.merged, TZ)
  })
})

describe("Element", () => {
  it.effect("load", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(new Node.Node({ type: Node.NodeType.Note }).load({}))
      assert.strictEqual(error._tag, "ParseError")
    }))

  it("save", () => {
    const data = new Node.NodeSettings().save(false)
    assert.property(data, "_dirty")
    assert.notProperty(new Node.NodeSettings().save(), "_dirty")
  })

  it.effect("the dirty bit round-trips through a dump", () =>
    Effect.gen(function*() {
      const n = new Node.Note()
      n.title = "dirty"
      const restored = new Node.Note()
      yield* restored.load(n.save(false))
      assert.isTrue(restored.dirty)

      const clean = new Node.Note()
      yield* clean.load(n.save())
      assert.isFalse(clean.dirty)
    }))
})

describe("fromJson", () => {
  const data = {
    id: "",
    parentId: "",
    timestamps: {
      created: "2000-01-01T00:00:00.000Z",
      updated: "2000-01-01T00:00:00.000Z"
    },
    nodeSettings: {
      newListItemPlacement: "TOP",
      graveyardState: "COLLAPSED",
      checkedListItemsPolicy: "DEFAULT"
    },
    annotationsGroup: {},
    kind: "notes#node",
    type: "NOTE"
  }

  it.effect("load", () =>
    Effect.gen(function*() {
      assert.isTrue(Option.isNone(yield* Node.fromJson({})))

      const node = yield* Node.fromJson(data)
      assert.instanceOf(Option.getOrThrow(node), Node.Note)
    }))

  it.effect("builds the class for each node type", () =>
    Effect.gen(function*() {
      const make = (type: string) => Effect.map(Node.fromJson({ ...data, type }), Option.getOrThrow)
      assert.instanceOf(yield* make("LIST"), Node.List)
      assert.instanceOf(yield* make("LIST_ITEM"), Node.ListItem)
      assert.instanceOf(yield* make("BLOB"), Node.Blob)
      assert.isTrue(Option.isNone(yield* Node.fromJson({ ...data, type: "SOMETHING_NEW" })))
    }))

  it.effect("fails on a merge conflict", () =>
    Effect.gen(function*() {
      const raw = { ...data, mergeConflict: { token: "x" } }
      const error = yield* Effect.flip(Node.fromJson(raw))
      assert.strictEqual(error._tag, "MergeError")
      assert.strictEqual(error.raw, raw)
    }))

  it.effect("gives nodes the env it is passed", () =>
    Effect.gen(function*() {
      const env = tickingEnv()
      const node = Option.getOrThrow(yield* Node.fromJson(data, { env }))
      assert.strictEqual(node.env, env)
      assert.strictEqual(node.timestamps.env, env)
      assert.strictEqual(node.annotations.env, env)
    }))
})

describe("currentEnv", () => {
  it.effect("follows the test clock", () =>
    Effect.gen(function*() {
      const env = yield* Node.currentEnv
      const note = new Node.Note({ env })
      assert.strictEqual(DateTime.toEpochMillis(note.timestamps.created), 0)
      assert.match(note.id, /^0\./)
    }))
})

// Fields gkeepapi never reads, or stores without looking at them, must not
// fail a sync when they turn up in a shape the fixtures do not show.
describe("lenient loading", () => {
  const raw = {
    kind: "notes#node",
    id: "note",
    type: "NOTE",
    parentId: "root",
    timestamps: { kind: "notes#timestamps", updated: "2020-02-27T04:14:18.261Z" },
    nodeSettings: { newListItemPlacement: "BOTTOM", graveyardState: "COLLAPSED", checkedListItemsPolicy: "GRAVEYARD" },
    annotationsGroup: { kind: "notes#annotationsGroup" }
  }

  it.effect("skips collaborators it cannot make sense of", () =>
    Effect.gen(function*() {
      const note = new Node.Note()
      yield* note.load({
        ...raw,
        roleInfo: [
          { email: "owner@example.com", role: "O", auxiliary_type: null },
          { role: "X", auxiliary_type: "None" },
          { email: "viewer@example.com", role: "VIEWER" },
          { email: 7, role: "W" }
        ],
        // The server's own `collaborators` is not `roleInfo` shaped.
        collaborators: { unexpected: true }
      })
      assert.deepStrictEqual(note.collaborators.all(), ["owner@example.com"])
    }))

  it.effect("reads the collaborators of a saved state, if they are in the shape it writes", () =>
    Effect.gen(function*() {
      const note = new Node.Note()
      yield* note.load({ ...raw, collaborators: [{ email: "owner@example.com", role: "O", auxiliary_type: "None" }] })
      assert.deepStrictEqual(note.collaborators.all(), ["owner@example.com"])

      yield* note.load({ ...raw, collaborators: "nonsense" })
      assert.deepStrictEqual(note.collaborators.all(), [])
    }))

  it.effect("accepts null text and titles, and anything as a kind or a label's deleted time", () =>
    Effect.gen(function*() {
      const note = new Node.Note()
      yield* note.load({
        ...raw,
        title: null,
        text: null,
        timestamps: { ...raw.timestamps, kind: 1 },
        annotationsGroup: { kind: null },
        labelIds: [{ labelId: "a", deleted: null }, { labelId: "b", deleted: 0 }]
      })
      assert.strictEqual(note.title, "")
      assert.strictEqual(note.text, "")
      assert.strictEqual(note.labels.length, 2)
    }))
})

describe("NodeLabels.remove", () => {
  it("leaves a note alone when it does not have the label", () => {
    const note = new Node.Note()
    const attached = new Node.Label()
    const other = new Node.Label()
    note.labels.add(attached)
    note.save()
    assert.isFalse(note.dirty)

    note.labels.remove(other)
    assert.isFalse(note.dirty)

    note.labels.remove(attached)
    assert.isTrue(note.dirty)
    assert.deepStrictEqual(note.labels.all(), [])
  })
})
