# gkeepapi-effect

[![CI](https://github.com/mambo001/gkeepapi-effect/actions/workflows/ci.yml/badge.svg)](https://github.com/mambo001/gkeepapi-effect/actions/workflows/ci.yml)

An unofficial Google Keep client for TypeScript, built on
[Effect](https://github.com/effect-ts/effect). A port of the Python library
[gkeepapi](https://github.com/kiwiz/gkeepapi).

```ts
import { NodeHttpClient } from "@effect/platform-node"
import { Effect, Layer, Redacted } from "effect"
import { Keep, Node } from "gkeepapi-effect"

const program = Effect.gen(function*() {
  const keep = yield* Keep.Keep
  yield* keep.sync()

  const note = yield* keep.createNote("Todo", "Eat breakfast")
  note.pinned = true
  note.color = Node.ColorValue.Red

  yield* keep.sync()
})

const KeepLive = Keep.Keep.layerMasterToken({
  email: "you@gmail.com",
  masterToken: Redacted.make("aas_et/...")
}).pipe(Layer.provide(NodeHttpClient.layerNodeHttp))

Effect.runPromise(program.pipe(Effect.provide(KeepLive)))
```

> Not an official Google API. It talks to the endpoints the Keep Android app uses,
> which can change without notice.

## Status

All of gkeepapi 0.17.1 is ported. The tests check the port against Python gkeepapi
itself (same edits, same sync request, same state), and `pnpm e2e` has run it
against a real account: syncing, creating, changing and deleting notes, lists and
labels, with every change read back by a second client.

Not tried against a real account: exchanging a browser login for a master token,
and adding collaborators.

## Install

Not on npm yet. From a checkout:

```sh
git clone https://github.com/mambo001/gkeepapi-effect.git
(cd gkeepapi-effect && pnpm install && pnpm build)

# in your project
pnpm add effect @effect/platform-node ./gkeepapi-effect
```

Needs `effect` 4.2 or later. Tested on Node 22 and 24.

## Authenticating

You need a master token (`aas_et/...`), obtained once per account:

1. Open <https://accounts.google.com/EmbeddedSetup> and log in.
2. Click "I agree". The page may then load forever, which is fine.
3. In the developer tools, copy the `oauth_token` cookie (`oauth2_4/...`).
4. Exchange it right away. It is short-lived and works once.

```sh
GKEEP_EMAIL=you@gmail.com GKEEP_OAUTH_TOKEN=oauth2_4/... pnpm example:master-token
```

The master token gives full access to the Google account and does not expire.
Treat it like the password. In code it is a `Redacted`, so it stays out of logs.

```ts
// From values
Keep.Keep.layerMasterToken({ email, masterToken })

// From configuration
Keep.Keep.layerConfig(Config.all({
  email: Config.String("GKEEP_EMAIL"),
  masterToken: Config.Redacted("GKEEP_MASTER_TOKEN")
}))
```

Building the layer requests an OAuth token, so a rejected master token fails
there with a `LoginError`.

## Usage

`Keep` holds a local copy of the notes. You read and change them in memory with
plain properties and methods. Only `sync` talks to the server: it sends what
changed and applies what changed remotely.

```ts
const keep = yield* Keep.Keep
yield* keep.sync()

// Find and get
const notes = yield* keep.find({ query: "milk", pinned: true })
const lists = yield* keep.find({ func: (node) => node instanceof Node.List })
const note = yield* keep.get("1a2b3c...") // Option

// Notes
const todo = yield* keep.createNote("Title", "Text")
todo.title = "New title"
todo.color = Node.ColorValue.Blue
todo.archived = true
todo.trash()

// Lists
const groceries = yield* keep.createList("Groceries", [["milk", false], ["eggs", true]])
const bread = groceries.add("bread", false, Node.NewListItemPlacementValue.Bottom)
bread.checked = true
groceries.items[0]?.indent(bread)
bread.delete()

// Labels
const work = yield* keep.findOrCreateLabel("work")
todo.labels.add(work)
const labelled = yield* keep.find({ labels: [work] })
yield* keep.deleteLabel(work.id)

// Media
for (const image of todo.images) {
  const url = yield* keep.getMediaLink(image) // short-lived
}

// Nothing reaches the server until this
yield* keep.sync()
```

### Keeping the state between runs

A first sync downloads every note. Store the state and restore it, and later
syncs only fetch what changed. Unsynced changes are part of the state, and the
format is the one gkeepapi writes.

```ts
const state = yield* keep.dump // plain JSON

// In a later run
yield* keep.restore(state)
yield* keep.sync()
```

[`examples/resume.ts`](examples/resume.ts) is a complete program that does this.

### Errors

| Error | When |
| --- | --- |
| `LoginError` | Google did not accept the credentials. |
| `ApiError` | The server answered with an error. `code` is its status. |
| `ResyncRequiredError` | The server wants a full resync: call `sync({ resync: true })`. |
| `UpgradeRecommendedError` | The server no longer accepts this client version. |
| `ParseError` | A response or a state did not have the expected shape. |
| `MergeError` | The server reported a merge conflict for a node. |
| `InvalidError` | The operation is not valid, such as adding a list item as a note. |
| `LabelError` | A label with that name exists already. |

Transport failures are Effect's `HttpClientError`. A rate limited request (429) is
retried with a backoff until it goes through, so put an `Effect.timeout` on `sync`
to bound that. A 401 refreshes the OAuth token and retries.

### Good to know

What Google's server does, as of December 2026:

- **The last write wins, per note.** A client with an old copy of a note
  overwrites the newer one whole. Sync before changing a note that may have
  changed elsewhere.
- **A category set by a client is dropped.** The server picks categories itself.
- **The reminders endpoint is gone** (404). `RemindersApi` is ported, but every
  call fails with an `ApiError`.

About the HTTP client: gpsoauth turns off ALPN for Google's auth endpoint, because
ALPN got logins refused. `NodeHttpClient.layerNodeHttp` is the one Effect client
on Node that connects that way, so the examples use it. Fetch worked too when
tried, but if a token that works in Python is refused, suspect the client first.

`Keep` is built from smaller services you can use directly: `KeepAuth`, `KeepApi`,
`MediaApi`, `RemindersApi` and `GpsOAuth`.

## Coming from gkeepapi

Same names in camelCase, behind `yield*`. The ones that differ:

| Python | TypeScript |
| --- | --- |
| `keep = gkeepapi.Keep()` | `const keep = yield* Keep.Keep` |
| `keep.authenticate(email, master_token)` | `Keep.Keep.layerMasterToken({ email, masterToken })` |
| `keep.authenticate(..., state=state)` | `yield* keep.restore(state)` |
| `keep.get(id)`, `keep.findLabel(name)` | the same, returning an `Option` |
| `keep.findLabel(name, create=True)` | `yield* keep.findOrCreateLabel(name)` |
| `keep.getMasterToken()` | `(yield* KeepAuth.KeepAuth).masterToken` |
| `note.new`, `len(note.labels)` | `note.isNew`, `note.labels.length` |
| `glist.sort_items(key, reverse)` | `list.sortItems(order)` |

Deliberate differences in behaviour:

- **A failed or interrupted sync keeps the changes** for the next one. gkeepapi
  drops them.
- **`sync` does not block.** Other fibers keep running. A note changed while its
  previous state is being sent keeps the newer state, and a timeout cannot leave a
  response half applied.
- **Deleting a label only touches the notes that have it.** gkeepapi marks every
  note changed, and sends the whole account again.
- **Annotations of an unknown kind are kept** and sent back unchanged. gkeepapi
  fails to load the note.
- **Collaborators survive a dump and restore.**
- **Timestamps** are `DateTime.Utc`, written with millisecond precision.
- **Not ported:** `Keep.logout`, the `DEBUG` checks, and the deprecated
  `Keep.login` and `Keep.resume`.

## Development

```sh
pnpm install
pnpm check   # typecheck
pnpm test    # unit tests, and parity with Python gkeepapi
pnpm build
pnpm e2e     # against a real account, see below
```

`pnpm e2e` needs `GKEEP_EMAIL` and `GKEEP_MASTER_TOKEN`, and writes to that
account: it creates two notes and a label named "gkeepapi-effect e2e ...", changes
them, and deletes them again. A guard refuses any request that would send a note
the test did not create.

The Python side of the parity tests is generated by the scripts in
[`test/fixtures/python`](test/fixtures/python).

## License

MIT. gkeepapi is © Kai Zhong and gpsoauth is © Simon Weber, both MIT. See
[LICENSE](LICENSE).
