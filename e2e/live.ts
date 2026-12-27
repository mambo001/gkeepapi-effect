/**
 * An end to end test against a real Google Keep account.
 *
 *   GKEEP_EMAIL=you@gmail.com GKEEP_MASTER_TOKEN=aas_et/... pnpm e2e
 *
 * It WRITES to the account: it creates two notes and a label, all named
 * "gkeepapi-effect e2e ...", changes them, and deletes them again at the end,
 * also when a step fails. It never changes anything else:
 *
 * - a guard in front of the HTTP client refuses any request that would send
 *   a note the test did not create,
 * - and at the end, the notes that were there before are compared with how
 *   they were at the start.
 *
 * Every change is made by one client and verified by a second one, which
 * only knows what the server tells it.
 *
 * It prints the test's own notes and counts, never the content of other notes.
 */
import { NodeHttpClient } from "@effect/platform-node"
import { Cause, Config, DateTime, Effect, Exit, Layer, Option, Redacted, Ref } from "effect"
import { HttpClient } from "effect/http"
import { isDeepStrictEqual } from "node:util"
import { Keep, KeepApi, KeepAuth, Node, RemindersApi } from "../src/index.ts"

const RUN = Date.now().toString(36)
const PREFIX = "gkeepapi-effect e2e"
const NOTE_TITLE = `${PREFIX} ${RUN} note`
const LIST_TITLE = `${PREFIX} ${RUN} list`
const LABEL_NAME = `${PREFIX} ${RUN}`

// ---------------------------------------------------------------------------
// Reporting

const results: Array<{ readonly name: string; readonly ok: boolean }> = []
const check = (name: string, ok: boolean, detail?: string) => {
  results.push({ name, ok })
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}${detail === undefined ? "" : `  (${detail})`}`)
}
const step = (name: string) => console.log(`\n${name}`)
const info = (text: string) => console.log(`        ${text}`)

/** Runs a part of the test. A failure is reported, and the rest still runs. */
const attempt = <A, E, R>(name: string, effect: Effect.Effect<A, E, R>): Effect.Effect<Option.Option<A>, never, R> =>
  Effect.matchCause(effect, {
    onSuccess: (value) => Option.some(value),
    onFailure: (cause) => {
      check(`${name} ran`, false, Cause.pretty(cause).split("\n")[0])
      return Option.none<A>()
    }
  })

// ---------------------------------------------------------------------------
// The guard: nothing but the test's own notes may be sent.

const ownIds = new Set<string>()
const sent: Array<{ readonly nodes: number; readonly labels: number }> = []

const own = <N extends Node.Node>(node: N): N => {
  ownIds.add(node.id)
  for (const child of node.children) {
    ownIds.add(child.id)
  }
  return node
}

const Guarded = Layer.effect(
  HttpClient.HttpClient,
  Effect.gen(function*() {
    const base = yield* HttpClient.HttpClient
    return HttpClient.make((request) => {
      if (request.url.endsWith("/notes/v1/changes") && request.body._tag === "Uint8Array") {
        const body = JSON.parse(new TextDecoder().decode(request.body.body))
        const nodes: Array<{ id: string; parentId?: string }> = body.nodes ?? []
        const foreign = nodes.filter((node) => !ownIds.has(node.id) && !ownIds.has(node.parentId ?? ""))
        if (foreign.length > 0) {
          return Effect.die(new Error(`Guard: refused to send ${foreign.length} note(s) the test did not create`))
        }
        nodes.forEach((node) => ownIds.add(node.id))
        sent.push({ nodes: nodes.length, labels: body.userInfo?.labels?.length ?? 0 })
      }
      return base.execute(request)
    })
  })
).pipe(Layer.provide(NodeHttpClient.layerNodeHttp))

// ---------------------------------------------------------------------------
// Helpers

/** A client with its own, empty copy of the notes. */
const newKeep = Effect.gen(function*() {
  return yield* Keep.Keep
}).pipe(Effect.provide(Layer.fresh(Keep.Keep.layer)))

type KeepService = Effect.Success<typeof newKeep>

const isOwn = (node: Node.TopLevelNode) => node.title.startsWith(PREFIX)

/**
 * What a note says, as one client sees it: the note and its children that are
 * not deleted, by id.
 *
 * This is the content, not the raw fields. The server answers a client that
 * sends a note with a partial copy of it and stamps its own times, so the raw
 * fields of the sender and of a client that fetches the note differ in ways
 * that mean nothing (a sort value as a number or as a string, timestamps).
 */
const content = (node: Node.TopLevelNode): Map<string, Record<string, unknown>> => {
  const out = new Map<string, Record<string, unknown>>()
  out.set(node.id, {
    type: node.type,
    title: node.title,
    text: node.text,
    color: node.color,
    pinned: node.pinned,
    archived: node.archived,
    trashed: node.trashed,
    deleted: node.deleted,
    labels: node.labels.all().map((label) => `${label.id}=${label.name}`).sort(),
    collaborators: node.collaborators.all().length
  })
  for (const child of node.children) {
    if (child.deleted) {
      continue
    }
    out.set(child.id, {
      type: child.type,
      parentId: child.parentId,
      text: child.text,
      // The order of the items of a list. The server gives the one item that
      // holds the text of a note a sort value of its own.
      ...(node instanceof Node.List ? { sort: child.sort } : {}),
      ...(child instanceof Node.ListItem ? { checked: child.checked, indentedUnder: child.parentItem?.id } : {})
    })
  }
  return out
}

/** The fields in which two views of a note differ. */
const differences = (a: Node.TopLevelNode, b: Node.TopLevelNode): Array<string> => {
  const [mine, theirs] = [content(a), content(b)]
  const out: Array<string> = []
  for (const id of new Set([...mine.keys(), ...theirs.keys()])) {
    const [x, y] = [mine.get(id), theirs.get(id)]
    if (x === undefined || y === undefined) {
      out.push(`${(x ?? y)?.["type"]} "${(x ?? y)?.["text"]}" only on one side`)
      continue
    }
    for (const key of Object.keys({ ...x, ...y })) {
      if (!isDeepStrictEqual(x[key], y[key])) {
        out.push(`${x["type"]}.${key}: ${JSON.stringify(x[key])} vs ${JSON.stringify(y[key])}`)
      }
    }
  }
  return out
}

/**
 * Syncs the observer, and checks that it sees a note as the writer has it:
 * the same content, in the same children.
 */
const agree = (name: string, observer: KeepService, node: Node.TopLevelNode) =>
  Effect.gen(function*() {
    yield* observer.sync()
    const seen = Option.getOrUndefined(yield* observer.get(node.id))
    if (seen === undefined) {
      check(name, false, "the second client does not see the note")
      return undefined
    }
    const diff = differences(node, seen)
    check(name, diff.length === 0, diff.length === 0 ? undefined : diff.join("; "))
    return seen
  })

/** Syncs the writer, and returns how many nodes that sent. */
const push = (writer: KeepService) =>
  Effect.gen(function*() {
    const first = sent.length
    yield* writer.sync()
    return sent.slice(first).reduce((total, request) => total + request.nodes, 0)
  })

/** The notes that are not the test's, in a form that can be compared later. */
const snapshot = (keep: KeepService) =>
  Effect.gen(function*() {
    const state = yield* keep.dump
    const nodes = new Map<string, unknown>()
    for (const node of state.nodes) {
      if (ownIds.has(node.id) || ownIds.has(node.parentId ?? "")) {
        continue
      }
      // The server sends no sort value for some nodes. A random one is made
      // up for those, as a number, where the server's are strings.
      nodes.set(node.id, typeof node.sortValue === "number" ? { ...node, sortValue: undefined } : node)
    }
    // Whenever the list of labels is written, the server stamps every label
    // with the time, so `updated` is compared separately.
    const labels = state.labels.filter((label) => !label.name.startsWith(PREFIX))
    return {
      nodes,
      labels: labels.map((label) => ({ ...label, timestamps: { ...label.timestamps, updated: undefined } })),
      labelsUpdated: labels.map((label) => label.timestamps.updated)
    }
  })

// ---------------------------------------------------------------------------
// The test

const test = Effect.gen(function*() {
  let writer = yield* newKeep
  const observer = yield* newKeep

  step("Full sync")
  const started = Date.now()
  yield* writer.sync()
  yield* observer.sync()
  const before = yield* snapshot(observer)
  const countBefore = (yield* observer.all).length
  check("two clients load the same account", (yield* writer.all).length === countBefore)
  info(`${countBefore} notes, ${before.labels.length} labels, ${Date.now() - started} ms for both`)
  const leftovers = (yield* observer.all).filter(isOwn)
  if (leftovers.length > 0) {
    info(`${leftovers.length} note(s) of an earlier run are still there, and will be deleted at the end`)
  }

  step("Create a note")
  let note = own(yield* writer.createNote(NOTE_TITLE, "first line\nsecond line"))
  note.color = Node.ColorValue.Blue
  note.pinned = true
  yield* writer.sync()
  own(note)
  check("it gets a server id", note.serverId !== undefined && !note.isNew)
  check("it is clean after the sync", !note.dirty)
  check("the writer can find it by its server id", Option.getOrUndefined(yield* writer.get(note.serverId ?? "")) === note)
  const seenNote = yield* agree("the second client sees the same note", observer, note)
  check(
    "with its title, text, color and pin",
    seenNote?.title === NOTE_TITLE && seenNote.text === "first line\nsecond line" &&
      seenNote.color === Node.ColorValue.Blue && seenNote.pinned
  )
  check("and no other note changed hands", (yield* observer.all).length === countBefore + 1)

  step("Create a list")
  const list = own(yield* writer.createList(LIST_TITLE, [["milk", false], ["eggs", true], ["bread", false]]))
  const [milk, eggs, bread] = list.items as [Node.ListItem, Node.ListItem, Node.ListItem]
  milk.indent(bread)
  yield* writer.sync()
  own(list)
  check("the items are clean after the sync", !list.dirty && list.items.every((item) => !item.isNew))
  const seenList = yield* agree("the second client sees the same list", observer, list)
  check(
    "with the items in order, checked and indented",
    String(seenList) === `${LIST_TITLE}\n☐ milk\n  ☐ bread\n☑ eggs`,
    String(seenList).split("\n").slice(1).join(" | ")
  )

  step("Change the note")
  note.title = `${NOTE_TITLE} (edited)`
  note.text = "rewritten"
  note.color = Node.ColorValue.Red
  note.pinned = false
  note.archived = true
  const sentForNote = yield* push(writer)
  const editedNote = yield* agree("the second client sees the same note", observer, note)
  check(
    "with the new title, text, color, pin and archive state",
    editedNote?.title === `${NOTE_TITLE} (edited)` && editedNote.text === "rewritten" &&
      editedNote.color === Node.ColorValue.Red && !editedNote.pinned && editedNote.archived
  )
  check("only the note and its text were sent", sentForNote === 2, `${sentForNote} nodes`)

  step("Change the list")
  eggs.checked = false
  milk.text = "oat milk"
  milk.dedent(bread)
  bread.delete()
  list.add("coffee", false, Node.NewListItemPlacementValue.Top)
  list.add("tea", true, Node.NewListItemPlacementValue.Bottom)
  yield* writer.sync()
  own(list)
  const editedList = yield* agree("the second client sees the same list", observer, list)
  check(
    "with items added at both ends, edited, unchecked, dedented and deleted",
    String(editedList) === `${LIST_TITLE}\n☐ coffee\n☐ oat milk\n☐ eggs\n☑ tea`,
    String(editedList).split("\n").slice(1).join(" | ")
  )

  step("Labels")
  const label = yield* writer.createLabel(LABEL_NAME)
  note.labels.add(label)
  list.labels.add(label)
  yield* writer.sync()
  yield* agree("the second client sees the same note", observer, note)
  const seenLabel = Option.getOrUndefined(yield* observer.findLabel(LABEL_NAME))
  check("the second client sees the label", seenLabel?.id === label.id)
  check("on both notes", (yield* observer.find({ labels: [label.id], archived: undefined })).length === 2)
  check("the other labels are still there", (yield* observer.labels).length === before.labels.length + 1)

  label.name = `${LABEL_NAME} renamed`
  list.labels.remove(label)
  yield* writer.sync()
  yield* agree("after a rename and a removal, the second client sees the same list", observer, list)
  check(
    "the label is renamed, and on one note",
    Option.getOrUndefined(yield* observer.getLabel(label.id))?.name === `${LABEL_NAME} renamed` &&
      (yield* observer.find({ labels: [label.id] })).length === 1
  )

  step("Carry unsynced changes into a new session")
  note.title = `${NOTE_TITLE} (restored)`
  list.add("sugar")
  own(list)
  const state: unknown = JSON.parse(JSON.stringify(yield* writer.dump))
  // The first writer is abandoned here, with its changes unsent.
  writer = yield* newKeep
  yield* writer.restore(state)
  check("the restored client has the unsynced changes", (yield* writer.all).filter((node) => node.dirty).length === 2)
  const requestsBefore = sent.length
  const sentAfterRestore = yield* push(writer)
  check(
    "it sends them, and fetches only what changed since",
    sent.length === requestsBefore + 1 && sentAfterRestore === 3,
    `${sentAfterRestore} nodes in ${sent.length - requestsBefore} request(s)`
  )
  note = Option.getOrThrow(yield* writer.get(note.id)) as Node.Note
  const restoredList = Option.getOrThrow(yield* writer.get(list.id)) as Node.List
  const restoredNote = yield* agree("the second client sees the same note", observer, note)
  check("with the title changed before the restore", restoredNote?.title === `${NOTE_TITLE} (restored)`)
  const seenRestoredList = yield* agree("and the same list", observer, restoredList)
  check(
    "with the item added before the restore",
    seenRestoredList instanceof Node.List && seenRestoredList.items.some((item) => item.text === "sugar")
  )

  step("Annotations")
  yield* attempt(
    "setting a category",
    Effect.gen(function*() {
      note.annotations.category = Node.CategoryValue.Books
      yield* writer.sync()
      yield* observer.sync()
      const seen = Option.getOrUndefined(yield* observer.get(note.id))
      // The server decides the category of a note by itself. gkeepapi can
      // set one, and so can this library, but whether it sticks is up to Google.
      info(`a category set by a client is ${seen?.annotations.category === undefined ? "dropped" : "kept"} by the server`)
      check("the note is otherwise as it was", seen !== undefined && differences(note, seen).length === 0)
    })
  )

  step("Trash")
  note.trash()
  yield* writer.sync()
  const trashedNote = yield* agree("the second client sees the same note", observer, note)
  check("in the trash", trashedNote?.trashed === true)
  check("where find leaves it out", !(yield* observer.find()).some((node) => node.id === note.id))
  note.untrash()
  yield* writer.sync()
  const untrashedNote = yield* agree("after restoring it, the second client sees the same note", observer, note)
  check("out of the trash", untrashedNote?.trashed === false)

  step("A change on both sides")
  yield* attempt(
    "editing the same note in two clients",
    Effect.gen(function*() {
      const other = Option.getOrThrow(yield* observer.get(restoredList.id)) as Node.List
      restoredList.title = `${LIST_TITLE} (first)`
      yield* writer.sync()
      // The second client has not seen that, and changes something else.
      other.color = Node.ColorValue.Green
      const exit = yield* Effect.exit(observer.sync())
      info(`the second client's sync: ${Exit.isSuccess(exit) ? "accepted" : Cause.pretty(exit.cause).split("\n")[0]}`)
      yield* writer.sync()
      info(
        restoredList.title === `${LIST_TITLE} (first)`
          ? "the server merged the two changes"
          : "the server took the later write whole: the title set first is gone (last write wins, per note)"
      )
      check("the two clients end up with the same list", differences(restoredList, other).length === 0)
    })
  )

  step("The sync endpoint, directly")
  yield* attempt(
    "low level requests",
    Effect.gen(function*() {
      const api = yield* KeepApi.KeepApi
      const stale = yield* Effect.exit(api.changes({ targetVersion: "not-a-version" }))
      info(
        `an invalid version is answered with: ${
          Exit.isSuccess(stale)
            ? `a response (forceFullResync: ${stale.value.forceFullResync ?? false}, nodes: ${stale.value.nodes?.length ?? 0})`
            : Cause.pretty(stale.cause).split("\n")[0]
        }`
      )
    }).pipe(Effect.provide(Layer.fresh(KeepApi.KeepApi.layer)))
  )
  yield* attempt(
    "an expired token",
    Effect.gen(function*() {
      // A session whose token Google will not accept, until it is refreshed.
      const real = yield* KeepAuth.KeepAuth
      const token = yield* Ref.make(Redacted.make("expired"))
      const refreshes = yield* Ref.make(0)
      const expired = KeepAuth.KeepAuth.of({
        ...real,
        authToken: Ref.get(token),
        refresh: real.refresh.pipe(
          Effect.tap((fresh) => Ref.set(token, fresh)),
          Effect.tap(() => Ref.update(refreshes, (n) => n + 1))
        )
      })
      const changes = yield* Effect.gen(function*() {
        return yield* (yield* KeepApi.KeepApi).changes()
      }).pipe(Effect.provide(Layer.fresh(KeepApi.KeepApi.layer)), Effect.provideService(KeepAuth.KeepAuth, expired))
      check(
        "is refreshed, and the request retried",
        (yield* Ref.get(refreshes)) === 1 && changes.toVersion.length > 0,
        `${yield* Ref.get(refreshes)} refresh`
      )
    })
  )

  step("Reminders (experimental in gkeepapi too)")
  yield* attempt(
    "the reminders client",
    Effect.gen(function*() {
      const reminders = yield* RemindersApi.RemindersApi
      const describe = (exit: Exit.Exit<unknown, unknown>) =>
        Exit.isSuccess(exit)
          ? `ok (${Object.keys((exit.value ?? {}) as object).join(", ") || "empty response"})`
          : Cause.pretty(exit.cause).split("\n")[0]

      const listed = yield* Effect.exit(reminders.list())
      info(`list: ${describe(listed)}`)
      if (Exit.isFailure(listed) || note.serverId === undefined) {
        info("the endpoint does not answer, so nothing more is tried")
        return
      }
      const due = DateTime.add(yield* DateTime.now, { days: 300 })
      const created = yield* Effect.exit(reminders.create(note.id, note.serverId, due))
      info(`create, on the test note: ${describe(created)}`)
      if (Exit.isSuccess(created)) {
        info(`delete: ${describe(yield* Effect.exit(reminders.delete(note.serverId)))}`)
      }
    }).pipe(Effect.provide(Layer.fresh(RemindersApi.RemindersApi.layer)))
  )

  return { before, countBefore }
})

/** Deletes everything the test created, in this run or an earlier one. */
const cleanUp = Effect.gen(function*() {
  step("Clean up")
  const keep = yield* newKeep
  yield* keep.sync()
  const notes = (yield* keep.find({ func: isOwn, trashed: null }))
  const labels = (yield* keep.labels).filter((label) => label.name.startsWith(PREFIX))
  for (const node of notes) {
    own(node).delete()
  }
  for (const label of labels) {
    yield* keep.deleteLabel(label.id)
  }
  yield* keep.sync()
  info(`deleted ${notes.length} note(s) and ${labels.length} label(s)`)
})

const verify = (expected: Option.Option<Effect.Success<typeof test>>) =>
  Effect.gen(function*() {
    step("The account afterwards, from a fresh full sync")
    const keep = yield* newKeep
    yield* keep.sync()
    const all = yield* keep.all
    check("none of the test's notes are left", !(yield* keep.find({ func: isOwn, trashed: null })).some(() => true))
    check("none of the test's labels are left", !(yield* keep.labels).some((label) => label.name.startsWith(PREFIX)))
    if (Option.isNone(expected)) {
      return
    }
    const { before, countBefore } = expected.value
    const after = yield* snapshot(keep)
    check("the number of notes is what it was", all.length === countBefore, `${all.length}`)
    const changed = Array.from(before.nodes).filter(([id, node]) => !isDeepStrictEqual(after.nodes.get(id), node))
    const added = Array.from(after.nodes.keys()).filter((id) => !before.nodes.has(id))
    check(
      `all ${before.nodes.size} nodes that were there before are unchanged`,
      changed.length === 0 && added.length === 0,
      changed.length + added.length === 0 ? undefined : `${changed.length} changed, ${added.length} new`
    )
    check("the labels that were there before are unchanged", isDeepStrictEqual(after.labels, before.labels))
    if (!isDeepStrictEqual(after.labelsUpdated, before.labelsUpdated)) {
      info("apart from their `updated` time: the server sets it on every label when the list of labels is written")
    }
  })

const main = Effect.gen(function*() {
  console.log(`gkeepapi-effect end to end test, run ${RUN}`)
  const outcome = yield* attempt("the test", test).pipe(
    Effect.ensuring(Effect.ignore(attempt("cleaning up", cleanUp)))
  )
  yield* attempt("verifying", verify(outcome))

  const failed = results.filter((result) => !result.ok)
  const nodes = sent.reduce((total, request) => total + request.nodes, 0)
  console.log(`\n${sent.length} sync requests, which sent ${nodes} nodes, all of them the test's own.`)
  console.log(`${results.length - failed.length} of ${results.length} checks passed.`)
  for (const result of failed) {
    console.log(`  FAILED: ${result.name}`)
  }
  return failed.length === 0
})

const Live = Layer.mergeAll(
  KeepAuth.KeepAuth.layerConfig(
    Config.all({
      email: Config.String("GKEEP_EMAIL"),
      masterToken: Config.Redacted("GKEEP_MASTER_TOKEN")
    })
  ).pipe(Layer.provide(NodeHttpClient.layerNodeHttp)),
  Guarded
)

Effect.runPromise(main.pipe(Effect.provide(Live))).then(
  (passed) => process.exit(passed ? 0 : 1),
  (error) => {
    console.error(`The test could not run: ${String(error).split("\n")[0]}`)
    process.exit(2)
  }
)
