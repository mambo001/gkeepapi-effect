/**
 * Prints the pinned notes of an account, then adds a note.
 *
 * The Keep state is kept in a file between runs, so only the first run does
 * a full sync. Later runs fetch what changed since.
 *
 *   GKEEP_EMAIL=you@gmail.com GKEEP_MASTER_TOKEN=aas_et/... node examples/resume.ts
 *
 * Set GKEEP_ADD_NOTE=1 to also create a note, which changes the account.
 * See examples/master-token.ts for how to get a master token.
 */
import { NodeFileSystem, NodeHttpClient, NodeRuntime } from "@effect/platform-node"
import { Config, Console, Effect, FileSystem, Layer } from "effect"
import { Keep } from "../src/index.ts"

const STATE_PATH = Config.String("GKEEP_STATE").pipe(Config.withDefault("default.keep-state.json"))

/** Loads the state of the last run, if there is one that still loads. */
const restore = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const keep = yield* Keep.Keep
  const path = yield* STATE_PATH
  if (!(yield* fs.exists(path))) {
    return
  }
  yield* fs.readFileString(path).pipe(
    Effect.flatMap((text) => Effect.try(() => JSON.parse(text) as unknown)),
    Effect.flatMap((state) => keep.restore(state)),
    Effect.catch((error) => Effect.logWarning(`Ignoring the state in ${path}`, error))
  )
})

const save = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const keep = yield* Keep.Keep
  yield* fs.writeFileString(yield* STATE_PATH, JSON.stringify(yield* keep.dump))
})

const program = Effect.gen(function*() {
  const keep = yield* Keep.Keep

  yield* restore
  // The server can ask for a full resync, for example when the state is too old.
  yield* keep.sync().pipe(
    Effect.catchTag("ResyncRequiredError", () => keep.sync({ resync: true }))
  )

  const all = yield* keep.all
  const labels = yield* keep.labels
  yield* Console.log(`${all.length} notes, ${labels.length} labels`)

  for (const note of yield* keep.find({ pinned: true })) {
    yield* Console.log(`\n${note.title || "(untitled)"} [${note.color}]\n${note.text}`)
  }

  if (yield* Config.Boolean("GKEEP_ADD_NOTE").pipe(Config.withDefault(false))) {
    const note = yield* keep.createNote("Hello from gkeepapi-effect", "Created through the API.")
    note.labels.add(yield* keep.findOrCreateLabel("api"))
    yield* keep.sync()
    yield* Console.log(`\nCreated https://keep.google.com/#NOTE/${note.serverId}`)
  }

  yield* save
})

// The client based on node:https connects the way gpsoauth does, without
// ALPN, which Google's auth endpoint is said to insist on. See the README.
const KeepLive = Keep.Keep.layerConfig(
  Config.all({
    email: Config.String("GKEEP_EMAIL"),
    masterToken: Config.Redacted("GKEEP_MASTER_TOKEN")
  })
).pipe(Layer.provide(NodeHttpClient.layerNodeHttp))

program.pipe(
  Effect.provide(Layer.mergeAll(KeepLive, NodeFileSystem.layer)),
  NodeRuntime.runMain
)
