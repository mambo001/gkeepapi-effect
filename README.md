# gkeepapi-effect

An unofficial client for the Google Keep API, written in TypeScript on top of
[Effect](https://github.com/effect-ts/effect). It is a port of the Python library
[gkeepapi](https://github.com/kiwiz/gkeepapi) (0.17.1), together with the parts of
[gpsoauth](https://github.com/simon-weber/gpsoauth) it needs to authenticate.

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

> This is not an official Google API, and Google does not support it. It talks to
> the endpoints the Keep Android app uses, which can change without notice. Keep
> has an [official API](https://developers.google.com/workspace/keep/api/reference/rest)
> for enterprise accounts.

## Status

The public API of gkeepapi is ported: the node model, sync, the state cache,
labels, media links and the reminders client. The few exceptions are listed under
[Coming from gkeepapi](#coming-from-gkeepapi). The test suite covers it against a
mocked HTTP client, using gkeepapi's own fixtures. It also checks the port against
Python gkeepapi itself: after the same series of edits, both send the same sync
request and dump the same state.

It has been run end to end against a real account (432 notes, a full sync in 12
parts), with `pnpm e2e`: authenticating with a master token, full and incremental
syncs, creating and changing notes and lists, list items (checking, indenting,
adding, deleting), labels, the trash, deleting, a restore of a dumped state with
unsynced changes, a media link, and the refresh of an expired token. Every change
was read back by a second client. The responses of a full sync of that account,
run through Python gkeepapi, give the same state as the port's.

Not tried against a real account: exchanging a browser login for a master token,
and adding collaborators (which would send someone an email). The reminders
client cannot be: see [What the server does](#what-the-server-does).

## Install

The package is not on npm. Add it from a checkout or from git, next to `effect`
(4.2 or later) and, on Node, `@effect/platform-node` for the HTTP client:

```sh
git clone https://github.com/mambo001/gkeepapi-effect.git
(cd gkeepapi-effect && pnpm install && pnpm build)

# in your project
pnpm add effect @effect/platform-node
pnpm add ./gkeepapi-effect
```

Nothing in the library itself is specific to Node: it needs an Effect `HttpClient`
and WebCrypto, so Bun and Deno should work as well. Only Node (24) is tested.

## Authenticating

Google accounts are authenticated with a master token: a long-lived token for the
account, which starts with `aas_et/`. Getting one is done once per account.

1. Open <https://accounts.google.com/EmbeddedSetup> in a browser and log in.
2. Click "I agree". The page may then load forever, which is fine.
3. In the developer tools, copy the value of the `oauth_token` cookie. It starts
   with `oauth2_4/`.
4. Exchange it right away, as it is short-lived and works once:

```sh
GKEEP_EMAIL=you@gmail.com GKEEP_OAUTH_TOKEN=oauth2_4/... pnpm example:master-token
```

or in code:

```ts
const masterToken = yield* KeepAuth.KeepAuth.exchangeToken({
  email: "you@gmail.com",
  oauthToken: Redacted.make("oauth2_4/...")
})
```

The master token gives full access to the Google account and does not expire.
Treat it as you would the password: keep it out of source files and out of git.
It is a `Redacted` value throughout, so it does not show up in logs.

There are three ways to build the `Keep` layer:

```ts
// From values you already have.
Keep.Keep.layerMasterToken({ email, masterToken })

// From configuration, here environment variables.
Keep.Keep.layerConfig(Config.all({
  email: Config.String("GKEEP_EMAIL"),
  masterToken: Config.Redacted("GKEEP_MASTER_TOKEN")
}))

// From a session you built yourself.
Keep.Keep.layer.pipe(Layer.provide(KeepAuth.KeepAuth.layer({ email, masterToken })))
```

Building the layer requests an OAuth token, so a master token that Google does
not accept fails there, with a `LoginError`. Logging in with a password
(`KeepAuth.KeepAuth.layerLogin`) is ported too, but gkeepapi deprecated it and Google
rejects it for most accounts.

## Usage

`Keep` holds a local copy of the notes. Reading and changing notes happens in
memory, with plain properties and methods. Only talking to the server is an
Effect: `sync` sends what changed and applies what changed remotely.

### Notes and lists

```ts
const keep = yield* Keep.Keep
yield* keep.sync()

// Find notes. Every criterion given must match.
const notes = yield* keep.find({ query: "milk", pinned: true })
const reds = yield* keep.find({ colors: [Node.ColorValue.Red], archived: false })
const lists = yield* keep.find({ func: (node) => node instanceof Node.List })

// Get one by id, as an Option.
const note = yield* keep.get("1a2b3c...")

// Create.
const todo = yield* keep.createNote("Title", "Text")
const groceries = yield* keep.createList("Groceries", [["milk", false], ["eggs", true]])

// Change.
todo.title = "New title"
todo.text = "New text"
todo.color = Node.ColorValue.Blue
todo.archived = true
todo.trash()

// Lists.
const bread = groceries.add("bread", false, Node.NewListItemPlacementValue.Bottom)
bread.checked = true
groceries.items[0]?.indent(bread)
for (const item of groceries.unchecked) {
  console.log(item.text)
}
bread.delete()

// Nothing reaches the server until this.
yield* keep.sync()
```

### Labels

```ts
const work = yield* keep.createLabel("work")           // fails with LabelError if it exists
const home = yield* keep.findOrCreateLabel("home")
const found = yield* keep.findLabel(/^wo/i)            // Option<Label>

todo.labels.add(work)
todo.labels.remove(work)
const labelled = yield* keep.find({ labels: [home] })

work.name = "Work"
yield* keep.deleteLabel(home.id)
```

### Media, collaborators, annotations

```ts
for (const image of note.images) {
  const url = yield* keep.getMediaLink(image)          // short-lived
}

note.collaborators.add("friend@gmail.com")
note.collaborators.all()

note.annotations.links                                  // link previews
note.annotations.category = Node.CategoryValue.Books
```

### Keeping the state between runs

A first sync downloads every note. To avoid that on later runs, store the state
and restore it: the next sync then only fetches what changed.

```ts
const state = yield* keep.dump                 // plain JSON
yield* fs.writeFileString("state.json", JSON.stringify(state))

// In a later run:
yield* keep.restore(JSON.parse(yield* fs.readFileString("state.json")))
yield* keep.sync()
```

The state has the same format gkeepapi writes, so a state file dumped by either
library can be restored by the other. Changes that were not synced yet are part
of the state.

`examples/resume.ts` is a complete program that does this:

```sh
GKEEP_EMAIL=you@gmail.com GKEEP_MASTER_TOKEN=aas_et/... pnpm example
```

### Errors

Failures are tagged errors in the error channel (`Errors` module):

| Error | When |
| --- | --- |
| `LoginError` | Google did not accept the credentials. |
| `BrowserLoginRequiredError` | A password login needs to be finished in a browser. |
| `ApiError` | The server answered with an error. `code` is its HTTP-like code. |
| `ResyncRequiredError` | The server wants a full resync: call `sync({ resync: true })`. |
| `UpgradeRecommendedError` | The server no longer accepts this client version. |
| `ParseError` | A response or state did not have the expected shape. |
| `MergeError` | The server reported a merge conflict for a node. |
| `InvalidError` | An operation was not valid, such as adding a non top level node. |
| `LabelError` | A label with that name exists already. |

Transport failures are Effect's own `HttpClientError`.

Requests that are rate limited (429) are retried with an exponential backoff
until they go through, as gkeepapi does. To bound that, put a timeout on the call:
`keep.sync().pipe(Effect.timeout("2 minutes"))`. A 401 refreshes the OAuth token
and retries, up to two times.

### What the server does

Things the end to end test showed about Google's side, in December 2026. They hold
for gkeepapi as well.

- **The last write wins, per note.** A client that sends a note it has an old copy
  of overwrites the newer one whole. There is no merging, so sync before changing
  a note that may have changed elsewhere.
- **Writing any label stamps all of them.** The whole list of labels is sent when
  one changes, and the server then sets the `updated` time of every label.
- **A category set by a client is dropped.** `annotations.category` can be set,
  but the server decides the category of a note itself.
- **The reminders endpoint is gone.** It answers 404, so every call of
  `RemindersApi` fails with an `ApiError` with that code. The client is ported for
  completeness. Keep's reminders now live in Google Tasks.
- **A version the server does not know** is answered with a request for a full
  resync, which `sync` fails with as a `ResyncRequiredError`.
- **The answer to a sent note is a partial copy of it**, with the server's own
  timestamps. The complete note arrives with a later sync.

### Time and randomness

Ids and timestamps of nodes that `Keep` creates come from Effect's `Clock` and
`Random` services, so they are deterministic under `TestClock`. A node constructed
directly (`new Node.Note()`) uses the system clock unless it is given an `env`.

### The HTTP client

The library only asks for an `HttpClient`, and which one it gets matters for
authenticating. Google's auth endpoint is sensitive to how the TLS connection is
made. gpsoauth turns off ALPN for it, with the comment that ALPN makes Google
answer "403 Bad Authentication". Of Effect's clients on Node 24:

| Client | Offers ALPN |
| --- | --- |
| `NodeHttpClient.layerNodeHttp` (`node:https`) | no |
| `FetchHttpClient.layer` (fetch) | `http/1.1` |
| `NodeHttpClient.layerUndici` | `http/1.1`, `h2` |

The examples use `NodeHttpClient.layerNodeHttp`, the one that connects as gpsoauth
does. In a test with a real account in December 2026, Google accepted a master
token over fetch as well, so ALPN is not refused across the board. If a master
token that works in Python is refused with `BadAuthentication`, the client is
still the first thing to suspect.

Only the auth requests are affected. To use a different client for the rest:

```ts
const AuthLive = KeepAuth.KeepAuth.layer({ email, masterToken }).pipe(
  Layer.provide(NodeHttpClient.layerNodeHttp)
)
const KeepLive = Keep.Keep.layer.pipe(
  Layer.provide(AuthLive),
  Layer.provide(FetchHttpClient.layer)
)
```

### Lower level services

`Keep` is built from smaller services, which can be used on their own:

- `KeepAuth.KeepAuth`: the session, with `authToken` and `refresh`.
- `KeepApi.KeepApi`: the sync endpoint, `changes({ targetVersion, nodes, labels })`.
- `MediaApi.MediaApi`: `get(blob)`.
- `RemindersApi.RemindersApi`: `create`, `update`, `delete`, `list`, `history`. As
  in gkeepapi these are experimental, and `Keep` does not use them. Google has
  retired the endpoint.
- `GpsOAuth.GpsOAuth`: `performMasterLogin`, `exchangeToken`, `performOAuth`.

## Coming from gkeepapi

Names are the same in camelCase, and the modules are namespaces.

| Python | TypeScript |
| --- | --- |
| `keep = gkeepapi.Keep()` | `const keep = yield* Keep.Keep` |
| `keep.authenticate(email, master_token)` | `Keep.Keep.layerMasterToken({ email, masterToken })` |
| `keep.authenticate(..., state=state)` | `yield* keep.restore(state)` |
| `keep.sync()`, `keep.sync(resync=True)` | `yield* keep.sync()`, `yield* keep.sync({ resync: true })` |
| `keep.dump()`, `keep.restore(state)` | `yield* keep.dump`, `yield* keep.restore(state)` |
| `keep.get(id)` | `yield* keep.get(id)`, an `Option` |
| `keep.all()`, `keep.labels()` | `yield* keep.all`, `yield* keep.labels` |
| `keep.find(query=..., labels=...)` | `yield* keep.find({ query, labels })` |
| `keep.createNote(title, text)` | `yield* keep.createNote(title, text)` |
| `keep.createList(title, items)` | `yield* keep.createList(title, items)` |
| `keep.createLabel(name)` | `yield* keep.createLabel(name)` |
| `keep.findLabel(name)` | `yield* keep.findLabel(name)`, an `Option` |
| `keep.findLabel(name, create=True)` | `yield* keep.findOrCreateLabel(name)` |
| `keep.getMediaLink(blob)` | `yield* keep.getMediaLink(blob)` |
| `keep.getMasterToken()` | `(yield* KeepAuth.KeepAuth).masterToken` |
| `gkeepapi.node.ColorValue.Red` | `Node.ColorValue.Red` |
| `note.new` | `note.isNew` |
| `len(note.labels)` | `note.labels.length` |
| `glist.sort_items(key, reverse)` | `list.sortItems(order)`, with an `Order<ListItem>` |
| `gkeepapi.exception.SyncException` | `Errors.ResyncRequiredError` and friends |

Things that deliberately work differently:

- **Annotations it does not know are kept.** gkeepapi fails to load a note with an
  annotation of an unknown kind. Here they are kept as they came and sent back
  unchanged.
- **Timestamps** are `DateTime.Utc` values, written with millisecond precision.
  The microseconds Python writes are accepted when reading.
- **`find` with a regular expression** searches with `String.prototype.search`, so
  the flags and `lastIndex` of the expression do not make results vary.
- **A failed sync keeps the changes.** If the request that carries local changes
  fails or is interrupted, they are sent again by the next sync. In gkeepapi they
  are dropped.
- **`sync` does not block.** In Python nothing else happens during a sync. Here
  other fibers keep running, so: syncs run one at a time, a note or label changed
  while its previous state is being sent keeps the newer state for the next sync,
  `dump` waits for a running sync, and a response is applied without interruption,
  so a timeout on `sync` cannot leave it half applied.
- **A response that fails to load** leaves no half attached nodes behind, and the
  next sync repairs what it left undone.
- **A node that arrives before its parent** waits for it. gkeepapi crashes.
- **A note deleted on the server** is removed without marking its parent changed,
  so nothing is sent back because of it.
- **Fields gkeepapi never looks at** are not validated, and collaborator entries
  without an email or with an unknown role are skipped.
- **Deleting a label only touches the notes that have it.** In gkeepapi it marks
  every note changed, so the next sync sends the whole account.
- **Collaborators survive a dump and restore.**
- **The device id** defaults to a hash of the email instead of the MAC address of
  the machine, so it does not depend on where the code runs.
- **Not ported**: `Keep.logout` (the session lives as long as its layer), the
  `DEBUG` consistency checks, and the deprecated `Keep.login` and `Keep.resume`
  names (their behaviour is in `KeepAuth`).

## Development

```sh
pnpm install
pnpm check    # typecheck
pnpm test     # vitest
pnpm build    # emit dist/
```

`pnpm e2e` runs `e2e/live.ts` against a real account, with `GKEEP_EMAIL` and
`GKEEP_MASTER_TOKEN` set. It writes to the account: it creates two notes and a
label named "gkeepapi-effect e2e ...", changes them, and deletes them again, also
when a step fails. A guard refuses any request that would send a note the test
did not create, and at the end every note that was there before is compared with
how it was. It prints the test's own notes and counts, never other notes.

`test/fixtures` holds gkeepapi's sync fixtures, and two files produced by running
them through Python gkeepapi 0.17.1: the state it dumps after loading
`keep-00.json`, and the request it sends after a scripted series of edits. The
tests make the port do the same and compare. `test/fixtures/python` has the
scripts that produce the two files from a checkout of gkeepapi:

```sh
cd test/fixtures/python
python3 -I -B dump.py /path/to/gkeepapi/src ../keep-00.json > ../keep-00.python-dump.json
python3 -I -B changes.py /path/to/gkeepapi/src ../keep-00.json > ../keep-00.python-changes.json
```

## License

MIT. gkeepapi is © Kai Zhong, gpsoauth is © Simon Weber, both under the MIT
license. See [LICENSE](LICENSE).
