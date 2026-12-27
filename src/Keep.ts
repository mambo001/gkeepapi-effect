/**
 * High level Google Keep client, a port of gkeepapi's `Keep` class.
 *
 * It manipulates a local copy of the Keep node tree. Notes are read and changed
 * in memory, and `sync` exchanges the changes with the server:
 *
 * ```ts
 * const program = Effect.gen(function*() {
 *   const keep = yield* Keep.Keep
 *   yield* keep.sync()
 *
 *   const note = yield* keep.createNote("Todo", "Eat breakfast")
 *   note.pinned = true
 *   note.color = Node.ColorValue.Red
 *
 *   yield* keep.sync()
 * })
 * ```
 */
import { type Config, Context, Effect, Layer, Option, Predicate, Schema, Semaphore } from "effect"
import type { HttpClient, HttpClientError } from "effect/http"
import {
  type ApiError,
  InvalidError,
  LabelError,
  type LoginError,
  type MergeError,
  ParseError,
  ResyncRequiredError,
  UpgradeRecommendedError
} from "./Errors.ts"
import { KeepApi } from "./KeepApi.ts"
import { KeepAuth, type Options as AuthOptions } from "./KeepAuth.ts"
import { MediaApi } from "./MediaApi.ts"
import {
  type Blob,
  type ColorValue,
  currentEnv,
  fromJson,
  Label,
  List,
  ListItem,
  type Node,
  type NodeEnv,
  Note,
  randomSortValue,
  Root,
  TopLevelNode
} from "./Node.ts"
import * as Wire from "./Wire.ts"

/** Criteria for {@link Keep} `find`. Every one given must match. */
export interface FindOptions {
  /** A string or regular expression to match against the title and text. */
  readonly query?: string | RegExp | undefined
  /** A filter function. */
  readonly func?: ((node: TopLevelNode) => boolean) | undefined
  /** Label ids or objects to match any of. An empty list matches notes with no labels. */
  readonly labels?: ReadonlyArray<string | Label> | undefined
  /** Colors to match any of. */
  readonly colors?: ReadonlyArray<ColorValue> | undefined
  /** Whether to match pinned notes. */
  readonly pinned?: boolean | undefined
  /** Whether to match archived notes. */
  readonly archived?: boolean | undefined
  /** Whether to match trashed notes. Defaults to `false`; `null` matches both. */
  readonly trashed?: boolean | null | undefined
}

export interface SyncOptions {
  /** Whether to discard the local state, unsynced changes included, and fetch everything again. */
  readonly resync?: boolean | undefined
}

/** Everything `sync` can fail with. */
export type SyncFailure =
  | ApiError
  | LoginError
  | HttpClientError.HttpClientError
  | ParseError
  | MergeError
  | ResyncRequiredError
  | UpgradeRecommendedError

const decodeState = Schema.decodeUnknownEffect(Wire.State)
const decodeNodeHeader = Schema.decodeUnknownEffect(Wire.NodeHeader)
const decodeLabelHeader = Schema.decodeUnknownEffect(Schema.Struct({ mainId: Schema.String }))

const matches = (query: string | RegExp, text: string): boolean =>
  Predicate.isString(query) ? text.includes(query) : text.search(query) !== -1

export class Keep extends Context.Service<Keep, {
  /**
   * Sync the local Keep tree with the server. Local changes to notes and
   * labels are detected and sent up, and remote changes are applied.
   *
   * If sending fails, the changes stay marked for the next sync.
   *
   * Only one sync runs at a time. Notes may be changed while one is running:
   * a note changed after its previous state was sent keeps the newer state,
   * which the next sync sends.
   */
  sync(options?: SyncOptions): Effect.Effect<void, SyncFailure>
  /**
   * Serialize the notes and labels, unsynced changes included. Pass the
   * result to `restore` in a later session to avoid a full sync.
   *
   * Waits for a running sync to finish.
   */
  readonly dump: Effect.Effect<Wire.StateEncoded>
  /**
   * Replace the local state with a previously dumped one. If the state does
   * not load, the local state is left empty.
   */
  restore(state: unknown): Effect.Effect<void, ParseError | MergeError>
  /** Get a note or list by its id or its server id. */
  get(nodeId: string): Effect.Effect<Option.Option<TopLevelNode>>
  /**
   * Register a top level node (and its children) for syncing up to the server.
   * There is no need to call this for nodes created by `createNote` or
   * `createList`, as they are added automatically.
   */
  add(node: Node): Effect.Effect<void, InvalidError>
  /** Find notes and lists based on the specified criteria. */
  find(options?: FindOptions): Effect.Effect<Array<TopLevelNode>>
  /**
   * Create a new managed note. Any changes to the note will be uploaded when
   * `sync` is called.
   */
  createNote(title?: string, text?: string): Effect.Effect<Note>
  /**
   * Create a new list and populate it. Any changes to the list will be
   * uploaded when `sync` is called.
   *
   * @param items The text and checked status of each list item.
   */
  createList(title?: string, items?: Iterable<readonly [text: string, checked: boolean]>): Effect.Effect<List>
  /** Create a new label. Fails with a `LabelError` if one with that name exists. */
  createLabel(name: string): Effect.Effect<Label, LabelError>
  /**
   * Find a label by name. A string matches the whole name, ignoring case; a
   * regular expression is searched for in the name.
   */
  findLabel(query: string | RegExp): Effect.Effect<Option.Option<Label>>
  /** Find a label by name, ignoring case, and create it if it does not exist. */
  findOrCreateLabel(name: string): Effect.Effect<Label>
  /** Get an existing label by its id. */
  getLabel(labelId: string): Effect.Effect<Option.Option<Label>>
  /** Deletes a label, and removes it from every note. */
  deleteLabel(labelId: string): Effect.Effect<void>
  /** Get all labels. */
  readonly labels: Effect.Effect<Array<Label>>
  /** Get the canonical link to the media of a blob. The link is short-lived. */
  getMediaLink(blob: Blob): Effect.Effect<string, InvalidError | ApiError | HttpClientError.HttpClientError>
  /** Get all notes and lists. */
  readonly all: Effect.Effect<Array<TopLevelNode>>
}>()("gkeepapi-effect/Keep") {
  /** Like {@link Keep.layer}, but with the API clients left to provide. */
  static readonly layerNoDeps: Layer.Layer<Keep, never, KeepApi | MediaApi> = Layer.effect(
    Keep,
    Effect.gen(function*() {
      const keepApi = yield* KeepApi
      const mediaApi = yield* MediaApi
      // Syncing reads and replaces the whole local state, so only one runs at a time.
      const lock = yield* Semaphore.make(1)

      let keepVersion: string | undefined
      let labels = new Map<string, Label>()
      let nodes = new Map<string, Node>()
      let sidMap = new Map<string, string>()
      // Nodes that arrived before the node they belong to.
      let orphans: Array<Node> = []
      let root = new Root({ env: yield* currentEnv })

      const clear = (env: NodeEnv) => {
        keepVersion = undefined
        labels = new Map()
        nodes = new Map()
        sidMap = new Map()
        orphans = []
        root = new Root({ env })
        nodes.set(Root.ID, root)
      }
      clear(root.env)

      const allNodes = (): Array<TopLevelNode> => root.children.filter((node) => node instanceof TopLevelNode)

      const addNode = (node: Node): Effect.Effect<void, InvalidError> =>
        Effect.suspend(() => {
          if (node.parentId !== Root.ID) {
            return Effect.fail(new InvalidError({ message: "Not a top level node" }))
          }
          nodes.set(node.id, node)
          root.append(node, false)
          return Effect.void
        })

      const findLabelSync = (query: string | RegExp): Label | undefined => {
        const name = Predicate.isString(query) ? query.toLowerCase() : undefined
        for (const label of labels.values()) {
          if (name !== undefined ? name === label.name.toLowerCase() : label.name.search(query) !== -1) {
            return label
          }
        }
        return undefined
      }

      const makeLabel = (name: string, env: NodeEnv): Label => {
        const label = new Label({ env })
        label.name = name
        labels.set(label.id, label)
        return label
      }

      const parseUserInfo = Effect.fnUntraced(function*(raw: Wire.UserInfo, env: NodeEnv) {
        const updated = new Map<string, Label>()
        for (const rawLabel of raw.labels ?? []) {
          const { mainId } = yield* Effect.mapError(
            decodeLabelHeader(rawLabel),
            (error) => new ParseError({ message: `Parse error in Label: ${error.message}`, raw: rawLabel })
          )
          // If the id is known, this is an update. Otherwise, it is a brand new label.
          let label = labels.get(mainId)
          if (label === undefined) {
            label = new Label({ env })
            yield* label.load(rawLabel)
            yield* Effect.logDebug(`Created label: ${mainId}`)
          } else if (label.dirty) {
            // Changed while the request was in flight: see `hydrateNodes`.
            yield* Effect.logDebug(`Kept the local changes to label: ${mainId}`)
          } else {
            yield* label.load(rawLabel)
            yield* Effect.logDebug(`Updated label: ${mainId}`)
          }
          updated.set(mainId, label)
        }

        // All remaining labels are deleted, apart from those the server does
        // not know yet because they were created while the request was in flight.
        for (const [labelId, label] of labels) {
          if (updated.has(labelId)) {
            continue
          }
          if (label.dirty) {
            updated.set(labelId, label)
          } else {
            yield* Effect.logDebug(`Deleted label: ${labelId}`)
          }
        }
        labels = updated
      })

      const hydrateNodes = Effect.fnUntraced(function*(
        raw: ReadonlyArray<unknown>,
        env: NodeEnv,
        sent: ReadonlySet<string>,
        createdNodes: Array<Node>,
        deletedNodes: Array<Node>,
        listItemNodes: Array<ListItem>
      ) {
        for (const rawNode of raw) {
          const header = yield* Effect.mapError(
            decodeNodeHeader(rawNode),
            (error) => new ParseError({ message: `Parse error in Node: ${error.message}`, raw: rawNode })
          )
          const isDeletion = !Predicate.hasProperty(rawNode, "parentId")
          let node = nodes.get(header.id)

          if (node !== undefined) {
            // We already know about this node.
            if (isDeletion) {
              // Without a parentId, this node has been deleted.
              deletedNodes.push(node)
            } else if (node.dirty) {
              // Every change was sent with the request and marked clean, so a
              // node that is dirty now was changed while the request was in
              // flight. Loading the response would undo that change and mark
              // the node clean, and the change would be lost. Keep the node
              // as it is, to be sent by the next sync. If this is the answer
              // to a version of the node that was sent, the next one builds
              // on it: take over its version.
              node.acknowledge(header, sent.has(node.id))
              if (node.serverId !== undefined) {
                sidMap.set(node.serverId, node.id)
              }
              yield* Effect.logDebug(`Kept the local changes to node: ${header.id}`)
            } else {
              // Otherwise this is an update. Load it into the existing node.
              yield* node.load(rawNode)
              if (node.serverId !== undefined) {
                sidMap.set(node.serverId, node.id)
              }
              yield* Effect.logDebug(`Updated node: ${header.id}`)
            }
          } else if (isDeletion) {
            yield* Effect.logDebug(`Discarded the deletion of an unknown node: ${header.id}`)
          } else {
            // This is a new node. Attempt to hydrate it.
            const created = yield* fromJson(rawNode, { env })
            if (Option.isNone(created)) {
              yield* Effect.logDebug("Discarded unknown node")
            } else {
              node = created.value
              nodes.set(header.id, node)
              if (node.serverId !== undefined) {
                sidMap.set(node.serverId, node.id)
              }
              createdNodes.push(node)
              yield* Effect.logDebug(`Created node: ${header.id}`)
            }
          }

          // If the node is a list item, keep track of it.
          if (node instanceof ListItem) {
            listItemNodes.push(node)
          }
        }
      })

      const parseNodes = Effect.fnUntraced(function*(
        raw: ReadonlyArray<unknown>,
        env: NodeEnv,
        sent: ReadonlySet<string> = new Set()
      ) {
        const createdNodes: Array<Node> = []
        const deletedNodes: Array<Node> = []
        const listItemNodes: Array<ListItem> = []

        // Loop over each updated node. Nodes are only attached to the tree
        // once all of them are loaded, so if one fails to load, the new ones
        // before it are forgotten again. Otherwise the next sync would take
        // them for known nodes, and never attach them.
        yield* hydrateNodes(raw, env, sent, createdNodes, deletedNodes, listItemNodes).pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              for (const node of createdNodes) {
                nodes.delete(node.id)
                if (node.serverId !== undefined) {
                  sidMap.delete(node.serverId)
                }
              }
            })
          )
        )

        // Attach each list item to its parent item. Indented items point to
        // the item they are indented under. This goes by the item a node is
        // actually attached to, not by the id it last named, so that it also
        // repairs what an earlier, failed load left undone.
        for (const node of listItemNodes) {
          const curr = node.superListItemId === undefined ? undefined : nodes.get(node.superListItemId)
          const currNode = curr instanceof ListItem ? curr : undefined
          const prevNode = node.parentItem
          if (prevNode === currNode) {
            continue
          }

          // Apply proper indentation.
          prevNode?.dedent(node, false)
          currNode?.indent(node, false)
        }

        // Attach created nodes to the tree, and with them the nodes that were
        // waiting for one of them.
        const unattached = [...orphans, ...createdNodes]
        orphans = []
        for (const node of unattached) {
          const parentNode = node.parentId === undefined ? undefined : nodes.get(node.parentId)
          if (parentNode === undefined) {
            // gkeepapi crashes here. Keep the node for when its parent arrives,
            // which may be with the next part of a long response.
            orphans.push(node)
            yield* Effect.logWarning(`Node ${node.id} has an unknown parent: ${node.parentId}`)
          } else {
            parentNode.append(node, false)
            yield* Effect.logDebug(`Attached node: ${node.id} to ${node.parentId}`)
          }
        }

        // Detach deleted nodes from the tree. This is not a local change, so
        // the parent is not marked dirty.
        for (const node of deletedNodes) {
          node.parent?.remove(node, false)
          nodes.delete(node.id)
          if (node.serverId !== undefined) {
            sidMap.delete(node.serverId)
          }
          yield* Effect.logDebug(`Deleted node: ${node.id}`)
        }
        if (deletedNodes.length > 0) {
          orphans = orphans.filter((node) => !deletedNodes.includes(node))
        }

        // Hydrate label references in notes.
        for (const node of allNodes()) {
          node.labels.hydrate((labelId) => labels.get(labelId))
        }
      })

      const findDirtyNodes = (): Array<Node> => {
        // Find nodes that aren't in our internal nodes list and insert them.
        for (const node of Array.from(nodes.values())) {
          for (const child of node.children) {
            if (!nodes.has(child.id)) {
              nodes.set(child.id, child)
            }
          }
        }

        // Collect all dirty nodes (any nodes from above will be caught too).
        return Array.from(nodes.values()).filter((node) => node.dirty)
      }

      const syncNotes = Effect.fnUntraced(function*(env: NodeEnv) {
        // Fetch updates until we reach the newest version.
        while (true) {
          yield* Effect.logDebug(`Starting keep sync: ${keepVersion}`)

          // Collect any changes and send them up to the server. Saving clears
          // the dirty flags, so if the request fails they are set again:
          // otherwise the changes would never be sent.
          const dirtyNodes = findDirtyNodes()
          const dirtyLabels = Array.from(labels.values()).filter((label) => label.dirty)
          const changes = yield* keepApi.changes({
            targetVersion: keepVersion,
            nodes: dirtyNodes.map((node) => node.save()),
            labels: dirtyLabels.length > 0 ? Array.from(labels.values(), (label) => label.save()) : undefined
          }).pipe(
            Effect.filterOrFail((changes) => changes.forceFullResync !== true, () => new ResyncRequiredError()),
            Effect.filterOrFail((changes) => changes.upgradeRecommended !== true, () => new UpgradeRecommendedError()),
            Effect.onError(() =>
              Effect.sync(() => {
                for (const element of [...dirtyNodes, ...dirtyLabels]) {
                  element.markDirty()
                }
              })
            )
          )

          // Apply the response in one go. An interruption half way, by a
          // timeout for example, would leave nodes that are known but not
          // attached to the tree, and the next sync would not repair that.
          const sent = new Set(dirtyNodes.map((node) => node.id))
          yield* Effect.uninterruptible(Effect.gen(function*() {
            // Hydrate labels.
            if (changes.userInfo !== undefined) {
              yield* parseUserInfo(changes.userInfo, env)
            }

            // Hydrate notes and any children.
            if (changes.nodes !== undefined) {
              yield* parseNodes(changes.nodes, env, sent)
            }

            keepVersion = changes.toVersion
          }))
          yield* Effect.logDebug(`Finishing sync: ${keepVersion}`)

          // Check if there are more changes to retrieve.
          if (changes.truncated !== true) {
            return
          }
        }
      })

      return Keep.of({
        sync: Effect.fn("Keep.sync")(function*(options) {
          const env = yield* currentEnv
          // Clear all state if we want to resync.
          if (options?.resync === true) {
            clear(env)
          }
          yield* syncNotes(env)
        }, lock.withPermit),

        // A node that is being sent is marked clean before the server has it.
        // A dump taken then would not carry that change as unsynced, so it
        // waits for a running sync.
        dump: lock.withPermit(Effect.sync(() => {
          // Find all nodes manually, as the Keep object isn't aware of new
          // list items until they've been synced to the server.
          const out: Array<Node> = []
          for (const node of allNodes()) {
            out.push(node, ...node.children)
          }
          return {
            keep_version: keepVersion ?? null,
            labels: Array.from(labels.values(), (label) => label.save(false)),
            nodes: out.map((node) => node.save(false))
          }
        })),

        restore: Effect.fn("Keep.restore")(function*(state) {
          const decoded = yield* Effect.mapError(
            decodeState(state),
            (error) => new ParseError({ message: `Parse error in the state: ${error.message}`, raw: state })
          )
          const env = yield* currentEnv
          clear(env)
          // A state that only loads in part is of no use: start empty instead.
          yield* Effect.gen(function*() {
            yield* parseUserInfo({ labels: decoded.labels }, env)
            yield* parseNodes(decoded.nodes, env)
            keepVersion = decoded.keep_version ?? undefined
          }).pipe(
            Effect.onError(() => Effect.sync(() => clear(env))),
            Effect.uninterruptible
          )
        }, lock.withPermit),

        get: (nodeId) =>
          Effect.sync(() => {
            const node = root.get(nodeId) ?? root.get(sidMap.get(nodeId) ?? "")
            return node instanceof TopLevelNode ? Option.some(node) : Option.none()
          }),

        add: addNode,

        find: (options = {}) =>
          Effect.sync(() => {
            const { archived, colors, func, pinned, query } = options
            const trashed = options.trashed === undefined ? false : options.trashed
            const labelIds = options.labels?.map((label) => (label instanceof Label ? label.id : label))

            return allNodes().filter((node) =>
              // Process the query.
              (query === undefined || matches(query, node.title) || matches(query, node.text)) &&
              // Process the func.
              (func === undefined || func(node)) &&
              // Process the labels.
              (labelIds === undefined ||
                (labelIds.length === 0 && node.labels.all().length === 0) ||
                labelIds.some((labelId) => node.labels.get(labelId) !== undefined)) &&
              // Process the colors.
              (colors === undefined || colors.includes(node.color)) &&
              // Process the pinned state.
              (pinned === undefined || node.pinned === pinned) &&
              // Process the archive state.
              (archived === undefined || node.archived === archived) &&
              // Process the trash state.
              (trashed === null || node.trashed === trashed)
            )
          }),

        createNote: Effect.fnUntraced(function*(title, text) {
          const node = new Note({ env: yield* currentEnv })
          if (title !== undefined) {
            node.title = title
          }
          if (text !== undefined) {
            node.text = text
          }
          yield* Effect.orDie(addNode(node))
          return node
        }),

        createList: Effect.fnUntraced(function*(title, items = []) {
          const env = yield* currentEnv
          const node = new List({ env })
          if (title !== undefined) {
            node.title = title
          }

          let sort = randomSortValue(env)
          for (const [text, checked] of items) {
            node.add(text, checked, sort)
            sort -= List.SORT_DELTA
          }
          yield* Effect.orDie(addNode(node))
          return node
        }),

        createLabel: Effect.fnUntraced(function*(name) {
          if (findLabelSync(name) !== undefined) {
            return yield* new LabelError({ message: "Label exists" })
          }
          return makeLabel(name, yield* currentEnv)
        }),

        findLabel: (query) => Effect.sync(() => Option.fromUndefinedOr(findLabelSync(query))),

        findOrCreateLabel: (name) => Effect.map(currentEnv, (env) => findLabelSync(name) ?? makeLabel(name, env)),

        getLabel: (labelId) => Effect.sync(() => Option.fromUndefinedOr(labels.get(labelId))),

        deleteLabel: (labelId) =>
          Effect.sync(() => {
            const label = labels.get(labelId)
            if (label === undefined) {
              return
            }
            label.delete()
            for (const node of allNodes()) {
              node.labels.remove(label)
            }
          }),

        labels: Effect.sync(() => Array.from(labels.values())),

        getMediaLink: (blob) => mediaApi.get(blob),

        all: Effect.sync(allNodes)
      })
    })
  )

  /** The Keep client, for an already authenticated session. */
  static readonly layer: Layer.Layer<Keep, never, KeepAuth | HttpClient.HttpClient> = Keep.layerNoDeps.pipe(
    Layer.provide([KeepApi.layer, MediaApi.layer])
  )

  /**
   * The Keep client, authenticated with a master token. Building the layer
   * requests an OAuth token, so it fails if the master token is not accepted.
   *
   * Nothing is synced until `sync` is called.
   */
  static readonly layerMasterToken = (
    options: AuthOptions
  ): Layer.Layer<Keep | KeepAuth, LoginError | HttpClientError.HttpClientError, HttpClient.HttpClient> =>
    Layer.provideMerge(Keep.layer, KeepAuth.layer(options))

  /** Like {@link Keep.layerMasterToken}, with the options read from configuration. */
  static readonly layerConfig = (
    options: Config.Config<AuthOptions>
  ): Layer.Layer<
    Keep | KeepAuth,
    LoginError | HttpClientError.HttpClientError | Config.ConfigError,
    HttpClient.HttpClient
  > => Layer.provideMerge(Keep.layer, KeepAuth.layerConfig(options))
}
