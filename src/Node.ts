/**
 * The Keep node tree: notes, lists, list items, labels, annotations and blobs.
 *
 * This is a port of gkeepapi's `node` module. The objects are mutable and track
 * whether they are dirty, which is what `Keep.sync` uses to decide what to send
 * to the server: change a property and the node (and its parents) become dirty.
 *
 * Mutation is synchronous and cannot fail. The operations that can fail return
 * an `Effect`: `load`, which parses untrusted data, and `ListItem.add`.
 */
import { Clock, DateTime, Effect, Option, Order, Predicate, Random, Schema } from "effect"
import { InvalidError, MergeError, ParseError } from "./Errors.ts"
import * as Wire from "./Wire.ts"

export {
  BlobType,
  CategoryValue,
  CheckedListItemsPolicyValue,
  ColorValue,
  GraveyardStateValue,
  NewListItemPlacementValue,
  NodeType,
  RoleValue,
  ShareRequestValue,
  SuggestValue
} from "./Wire.ts"

import {
  BlobType,
  CategoryValue,
  CheckedListItemsPolicyValue,
  ColorValue,
  GraveyardStateValue,
  NewListItemPlacementValue,
  NodeType,
  RoleValue,
  ShareRequestValue
} from "./Wire.ts"

/**
 * Where nodes get the current time and their randomness from.
 *
 * Node mutation is synchronous, so it cannot ask the Effect runtime for the
 * `Clock` and `Random` services on each call. Instead every node carries one of
 * these. Nodes made through the `Keep` service get {@link currentEnv}, which is
 * backed by those services (and so follows `TestClock`); nodes constructed
 * directly default to {@link systemEnv}.
 */
export interface NodeEnv {
  /** The current time, in milliseconds since the epoch. */
  readonly now: () => number
  /** A random number, at least 0 and less than 1. */
  readonly random: () => number
}

/** A {@link NodeEnv} that reads the system clock and `Math.random`. */
export const systemEnv: NodeEnv = {
  now: () => Date.now(),
  random: () => Math.random()
}

/** A {@link NodeEnv} backed by the `Clock` and `Random` services of the running fiber. */
export const currentEnv: Effect.Effect<NodeEnv> = Effect.gen(function*() {
  const clock = yield* Clock.Clock
  const random = yield* Random.Random
  return {
    now: () => clock.currentTimeMillisUnsafe(),
    random: () => random.nextDoubleUnsafe()
  }
})

/** Options every element constructor accepts. */
export interface ElementOptions {
  readonly env?: NodeEnv | undefined
}

/** The Unix epoch. Keep uses it to mean "never" for `trashed` and `deleted`. */
export const EPOCH: DateTime.Utc = DateTime.makeUnsafe(0)

/** Formats a timestamp the way the Keep API does: `2020-02-27T04:14:18.261Z`. */
export const formatTimestamp: (dt: DateTime.Utc) => string = DateTime.formatIso

const nowUtc = (env: NodeEnv): DateTime.Utc => DateTime.makeUnsafe(env.now())

/** A random integer between `min` and `max`, both inclusive. */
const randomInt = (env: NodeEnv, min: number, max: number): number =>
  min + Math.floor(env.random() * (max - min + 1))

const randomHex = (env: NodeEnv, digits: number): string => {
  let out = ""
  for (let i = 0; i < digits; i++) {
    out += randomInt(env, 0, 15).toString(16)
  }
  return out
}

/** Generates a sort value, as gkeepapi does for new nodes and list items. */
export const randomSortValue = (env: NodeEnv = systemEnv): number => randomInt(env, 1000000000, 9999999999)

const LABEL_ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789"

const makeDecoder = <S extends Schema.ConstraintDecoder<unknown>>(schema: S, name: string) => {
  const decode = Schema.decodeUnknownEffect(schema)
  return (raw: unknown): Effect.Effect<S["Type"], ParseError> =>
    Effect.mapError(decode(raw), (error) => new ParseError({ message: `Parse error in ${name}: ${error.message}`, raw }))
}

const decodeTimestamps = makeDecoder(Wire.Timestamps, "NodeTimestamps")
const decodeSettings = makeDecoder(Wire.Settings, "NodeSettings")
const decodeWebLink = makeDecoder(Wire.WebLinkAnnotation, "WebLink")
const decodeCategory = makeDecoder(Wire.CategoryAnnotation, "Category")
const decodeTaskAssist = makeDecoder(Wire.TaskAssistAnnotation, "TaskAssist")
const decodeContext = makeDecoder(Wire.ContextAnnotation, "Context")
const decodeAnnotationsGroup = makeDecoder(Wire.AnnotationsGroup, "NodeAnnotations")
const decodeLabel = makeDecoder(Wire.Label, "Label")
const decodeLabelRefs = makeDecoder(Wire.LabelRefs, "NodeLabels")
const decodeRoleInfos = makeDecoder(Schema.Array(Wire.RoleInfo), "NodeCollaborators")
const decodeSavedCollaborators = Schema.decodeUnknownOption(Schema.Array(Wire.RoleInfo))
const decodeShareRequests = makeDecoder(Wire.ShareRequests, "NodeCollaborators")
const decodeNode = makeDecoder(Wire.Node, "Node")
const decodeTopLevelNode = makeDecoder(Wire.TopLevelNode, "TopLevelNode")
const decodeListItem = makeDecoder(Wire.ListItem, "ListItem")
const decodeBlob = makeDecoder(Wire.Blob, "Blob")
const decodeNodeAudio = makeDecoder(Wire.NodeAudio, "NodeAudio")
const decodeNodeImage = makeDecoder(Wire.NodeImage, "NodeImage")
const decodeNodeDrawing = makeDecoder(Wire.NodeDrawing, "NodeDrawing")
const decodeNodeDrawingInfo = makeDecoder(Wire.NodeDrawingInfo, "NodeDrawingInfo")

/** `None` in Python's `save` output is `null` on the wire. */
const orNull = <A>(value: A | undefined): A | null => (value === undefined ? null : value)

/** Mirrors `raw.get(key, fallback)`: an absent key keeps the fallback, a `null` clears. */
const getOr = <A>(value: A | null | undefined, fallback: A | undefined): A | undefined =>
  value === undefined ? fallback : value === null ? undefined : value

const toNumber = (value: number | string | undefined): number | undefined =>
  value === undefined ? undefined : Number(value)

interface DirtyFlag {
  readonly _dirty?: boolean
}

/** Base class for everything that can be serialized and tracks whether it changed. */
export abstract class Element {
  /** Where this element reads the time and randomness from. */
  readonly env: NodeEnv
  protected _dirty = false

  constructor(options?: ElementOptions) {
    this.env = options?.env ?? systemEnv
  }

  /**
   * Serialize into the raw representation.
   *
   * @param clean Whether to clear the dirty bit (the default). When `false`,
   * the dirty bit is written into the output instead, for `Keep.dump`.
   */
  abstract save(clean?: boolean): unknown

  /** Whether this element has changes that were not saved yet. */
  get dirty(): boolean {
    return this._dirty
  }

  /**
   * Marks this element as changed without altering it, so that it is sent
   * again. `Keep.sync` uses it when a request with this element's changes fails.
   *
   * @internal
   */
  markDirty(): void {
    this._dirty = true
  }

  protected saveDirty(clean: boolean): DirtyFlag {
    if (clean) {
      this._dirty = false
      return {}
    }
    return { _dirty: this._dirty }
  }

  protected loadDirty(raw: DirtyFlag): void {
    this._dirty = raw._dirty ?? false
  }
}

const generateAnnotationId = (env: NodeEnv): string =>
  [8, 4, 4, 4, 12].map((digits) => randomHex(env, digits)).join("-")

/** Note annotations base class. */
export abstract class Annotation extends Element {
  /** Annotations nested in a {@link Context} have no id. */
  id: string | undefined

  constructor(options?: ElementOptions) {
    super(options)
    this.id = generateAnnotationId(this.env)
  }

  abstract override save(clean?: boolean): Wire.AnnotationEncoded

  protected loadBase(raw: DirtyFlag & { readonly id?: string | null }): void {
    this.loadDirty(raw)
    this.id = raw.id ?? undefined
  }

  protected saveBase(clean: boolean): DirtyFlag & { readonly id?: string } {
    const dirty = this.saveDirty(clean)
    return this.id === undefined ? {} : { ...dirty, id: this.id }
  }
}

/** Represents a link annotation on a {@link TopLevelNode}. */
export class WebLink extends Annotation {
  private _title: string | undefined = undefined
  private _url = ""
  private _imageUrl: string | undefined = undefined
  private _provenanceUrl = ""
  private _description: string | undefined = undefined

  /** Unserialize from the raw representation. */
  load(raw: unknown): Effect.Effect<void, ParseError> {
    return Effect.map(decodeWebLink(raw), (decoded) => this.assign(decoded))
  }

  /** @internal */
  assign(raw: Wire.WebLinkAnnotation): void {
    this.loadBase(raw)
    this._title = getOr(raw.webLink.title, this._title)
    this._url = raw.webLink.url
    this._imageUrl = getOr(raw.webLink.imageUrl, this._imageUrl)
    this._provenanceUrl = raw.webLink.provenanceUrl
    this._description = getOr(raw.webLink.description, this._description)
  }

  save(clean = true): typeof Wire.WebLinkAnnotation.Encoded {
    return {
      ...this.saveBase(clean),
      webLink: {
        title: orNull(this._title),
        url: this._url,
        imageUrl: orNull(this._imageUrl),
        provenanceUrl: this._provenanceUrl,
        description: orNull(this._description)
      }
    }
  }

  /** The link title. */
  get title(): string | undefined {
    return this._title
  }
  set title(value: string | undefined) {
    this._title = value
    this._dirty = true
  }

  /** The link url. */
  get url(): string {
    return this._url
  }
  set url(value: string) {
    this._url = value
    this._dirty = true
  }

  /** The link image url. */
  get imageUrl(): string | undefined {
    return this._imageUrl
  }
  set imageUrl(value: string | undefined) {
    this._imageUrl = value
    this._dirty = true
  }

  /** The provenance url. */
  get provenanceUrl(): string {
    return this._provenanceUrl
  }
  set provenanceUrl(value: string) {
    this._provenanceUrl = value
    this._dirty = true
  }

  /** The link description. */
  get description(): string | undefined {
    return this._description
  }
  set description(value: string | undefined) {
    this._description = value
    this._dirty = true
  }
}

/** Represents a category annotation on a {@link TopLevelNode}. */
export class Category extends Annotation {
  private _category: CategoryValue

  constructor(options: ElementOptions & { readonly category: CategoryValue }) {
    super(options)
    this._category = options.category
  }

  /** Unserialize from the raw representation. */
  load(raw: unknown): Effect.Effect<void, ParseError> {
    return Effect.map(decodeCategory(raw), (decoded) => this.assign(decoded))
  }

  /** @internal */
  assign(raw: Wire.CategoryAnnotation): void {
    this.loadBase(raw)
    this._category = raw.topicCategory.category
  }

  save(clean = true): typeof Wire.CategoryAnnotation.Encoded {
    return {
      ...this.saveBase(clean),
      topicCategory: { category: this._category }
    }
  }

  /** The category. */
  get category(): CategoryValue {
    return this._category
  }
  set category(value: CategoryValue) {
    this._category = value
    this._dirty = true
  }
}

/** A task suggestion. What Keep uses it for is unknown. */
export class TaskAssist extends Annotation {
  private _suggest: string | undefined = undefined

  /** Unserialize from the raw representation. */
  load(raw: unknown): Effect.Effect<void, ParseError> {
    return Effect.map(decodeTaskAssist(raw), (decoded) => this.assign(decoded))
  }

  /** @internal */
  assign(raw: Wire.TaskAssistAnnotation): void {
    this.loadBase(raw)
    this._suggest = raw.taskAssist.suggestType ?? undefined
  }

  save(clean = true): typeof Wire.TaskAssistAnnotation.Encoded {
    return {
      ...this.saveBase(clean),
      taskAssist: { suggestType: orNull(this._suggest) }
    }
  }

  /** The suggestion, for example {@link SuggestValue.GroceryItem}. */
  get suggest(): string | undefined {
    return this._suggest
  }
  set suggest(value: string | undefined) {
    this._suggest = value
    this._dirty = true
  }
}

/** Represents a context annotation, which may contain other annotations. */
export class Context extends Annotation {
  /** @internal */
  readonly entries = new Map<string, Annotation>()

  /** Unserialize from the raw representation. */
  load(raw: unknown): Effect.Effect<void, ParseError> {
    return Effect.map(decodeContext(raw), (decoded) => this.assign(decoded))
  }

  /** @internal */
  assign(raw: Wire.ContextAnnotation): void {
    this.loadBase(raw)
    this.entries.clear()
    for (const [key, entry] of Object.entries(raw.context)) {
      this.entries.set(key, NodeAnnotations.fromJson({ [key]: entry }, this))
    }
  }

  save(clean = true): typeof Wire.ContextAnnotation.Encoded {
    const base = this.saveBase(clean)
    const context: Record<string, unknown> = {}
    for (const entry of this.entries.values()) {
      Object.assign(context, entry.save(clean))
    }
    return { ...base, context }
  }

  /** Get all sub annotations. */
  all(): Array<Annotation> {
    return Array.from(this.entries.values())
  }

  override get dirty(): boolean {
    return super.dirty || this.all().some((annotation) => annotation.dirty)
  }
}

/**
 * An annotation of a kind this library does not model, or a known kind whose
 * content did not have the expected shape. It is read-only and saved back
 * exactly as it was loaded, so syncing a note does not drop it.
 */
export class UnknownAnnotation extends Annotation {
  /** The annotation as it was loaded. */
  readonly raw: Wire.UnknownAnnotation

  constructor(options: ElementOptions & { readonly raw: Wire.UnknownAnnotation }) {
    super(options)
    this.raw = options.raw
    this.id = Predicate.isString(options.raw["id"]) ? options.raw["id"] : undefined
  }

  save(_clean = true): Wire.UnknownAnnotation {
    return this.raw
  }
}

/** Represents the annotation container on a {@link TopLevelNode}. */
export class NodeAnnotations extends Element {
  private readonly _annotations = new Map<string | undefined, Annotation>()

  /** The number of annotations. */
  get length(): number {
    return this._annotations.size
  }

  /**
   * Construct an annotation from its raw representation.
   *
   * The kind is picked by the key the annotation carries, in the order
   * `webLink`, `topicCategory`, `taskAssist`, `context`. Anything else, or a
   * known kind with unexpected content, becomes an {@link UnknownAnnotation}.
   */
  static fromJson(raw: Wire.UnknownAnnotation, options?: ElementOptions): Annotation {
    const env = options?.env
    if ("webLink" in raw) {
      const decoded = Schema.decodeUnknownOption(Wire.WebLinkAnnotation)(raw)
      if (Option.isSome(decoded)) {
        const annotation = new WebLink({ env })
        annotation.assign(decoded.value)
        return annotation
      }
    } else if ("topicCategory" in raw) {
      const decoded = Schema.decodeUnknownOption(Wire.CategoryAnnotation)(raw)
      if (Option.isSome(decoded)) {
        const annotation = new Category({ env, category: decoded.value.topicCategory.category })
        annotation.assign(decoded.value)
        return annotation
      }
    } else if ("taskAssist" in raw) {
      const decoded = Schema.decodeUnknownOption(Wire.TaskAssistAnnotation)(raw)
      if (Option.isSome(decoded)) {
        const annotation = new TaskAssist({ env })
        annotation.assign(decoded.value)
        return annotation
      }
    } else if ("context" in raw) {
      const decoded = Schema.decodeUnknownOption(Wire.ContextAnnotation)(raw)
      if (Option.isSome(decoded)) {
        const annotation = new Context({ env })
        annotation.assign(decoded.value)
        return annotation
      }
    }
    return new UnknownAnnotation({ env, raw })
  }

  /** Get all annotations. */
  all(): Array<Annotation> {
    return Array.from(this._annotations.values())
  }

  /** Unserialize from the raw representation. */
  load(raw: unknown): Effect.Effect<void, ParseError> {
    return Effect.map(decodeAnnotationsGroup(raw), (decoded) => this.assign(decoded))
  }

  /** @internal */
  assign(raw: Wire.AnnotationsGroup): void {
    this.loadDirty(raw)
    this._annotations.clear()
    for (const rawAnnotation of raw.annotations ?? []) {
      const annotation = NodeAnnotations.fromJson(rawAnnotation, this)
      this._annotations.set(annotation.id, annotation)
    }
  }

  save(clean = true): Wire.AnnotationsGroupEncoded {
    const dirty = this.saveDirty(clean)
    return {
      ...dirty,
      kind: "notes#annotationsGroup",
      ...(this._annotations.size > 0
        ? { annotations: this.all().map((annotation) => annotation.save(clean)) }
        : {})
    }
  }

  private categoryNode(): Category | undefined {
    for (const annotation of this._annotations.values()) {
      if (annotation instanceof Category) {
        return annotation
      }
    }
    return undefined
  }

  /** The category. Set it to `undefined` to remove it. */
  get category(): CategoryValue | undefined {
    return this.categoryNode()?.category
  }
  set category(value: CategoryValue | undefined) {
    const node = this.categoryNode()
    if (value === undefined) {
      if (node !== undefined) {
        this._annotations.delete(node.id)
      }
    } else if (node === undefined) {
      const created = new Category({ env: this.env, category: value })
      this._annotations.set(created.id, created)
    } else {
      node.category = value
    }
    this._dirty = true
  }

  /** Get all links. */
  get links(): Array<WebLink> {
    return this.all().filter((annotation) => annotation instanceof WebLink)
  }

  /** Add an annotation. */
  append<A extends Annotation>(annotation: A): A {
    this._annotations.set(annotation.id, annotation)
    this._dirty = true
    return annotation
  }

  /** Removes an annotation. */
  remove(annotation: Annotation): void {
    this._annotations.delete(annotation.id)
    this._dirty = true
  }

  override get dirty(): boolean {
    return super.dirty || this.all().some((annotation) => annotation.dirty)
  }
}

/** Represents the timestamps associated with a {@link TopLevelNode}. */
export class NodeTimestamps extends Element {
  private _created: DateTime.Utc
  private _deleted: DateTime.Utc | undefined = undefined
  private _trashed: DateTime.Utc | undefined = undefined
  private _updated: DateTime.Utc
  private _edited: DateTime.Utc | undefined

  constructor(options?: ElementOptions & { readonly createTime?: DateTime.Utc | undefined }) {
    super(options)
    const createTime = options?.createTime ?? nowUtc(this.env)
    this._created = createTime
    this._updated = createTime
    this._edited = createTime
  }

  /** Unserialize from the raw representation. */
  load(raw: unknown): Effect.Effect<void, ParseError> {
    return Effect.map(decodeTimestamps(raw), (decoded) => this.assign(decoded))
  }

  /** @internal */
  assign(raw: Wire.Timestamps): void {
    this.loadDirty(raw)
    if (raw.created !== undefined) {
      this._created = raw.created
    }
    this._deleted = raw.deleted
    this._trashed = raw.trashed
    this._updated = raw.updated
    this._edited = raw.userEdited
  }

  save(clean = true): Wire.TimestampsEncoded {
    return {
      ...this.saveDirty(clean),
      kind: "notes#timestamps",
      created: formatTimestamp(this._created),
      ...(this._deleted !== undefined ? { deleted: formatTimestamp(this._deleted) } : {}),
      ...(this._trashed !== undefined ? { trashed: formatTimestamp(this._trashed) } : {}),
      updated: formatTimestamp(this._updated),
      ...(this._edited !== undefined ? { userEdited: formatTimestamp(this._edited) } : {})
    }
  }

  /** The creation datetime. */
  get created(): DateTime.Utc {
    return this._created
  }
  set created(value: DateTime.Utc) {
    this._created = value
    this._dirty = true
  }

  /** The deletion datetime. */
  get deleted(): DateTime.Utc | undefined {
    return this._deleted
  }
  set deleted(value: DateTime.Utc | undefined) {
    this._deleted = value
    this._dirty = true
  }

  /** The move-to-trash datetime. */
  get trashed(): DateTime.Utc | undefined {
    return this._trashed
  }
  set trashed(value: DateTime.Utc | undefined) {
    this._trashed = value
    this._dirty = true
  }

  /** The updated datetime. */
  get updated(): DateTime.Utc {
    return this._updated
  }
  set updated(value: DateTime.Utc) {
    this._updated = value
    this._dirty = true
  }

  /** The user edited datetime. */
  get edited(): DateTime.Utc | undefined {
    return this._edited
  }
  set edited(value: DateTime.Utc | undefined) {
    this._edited = value
    this._dirty = true
  }
}

/** Represents the settings associated with a {@link TopLevelNode}. */
export class NodeSettings extends Element {
  private _newListItemPlacement: NewListItemPlacementValue = NewListItemPlacementValue.Bottom
  private _graveyardState: GraveyardStateValue = GraveyardStateValue.Collapsed
  private _checkedListItemsPolicy: CheckedListItemsPolicyValue = CheckedListItemsPolicyValue.Graveyard

  /** Unserialize from the raw representation. */
  load(raw: unknown): Effect.Effect<void, ParseError> {
    return Effect.map(decodeSettings(raw), (decoded) => this.assign(decoded))
  }

  /** @internal */
  assign(raw: Wire.Settings): void {
    this.loadDirty(raw)
    this._newListItemPlacement = raw.newListItemPlacement
    this._graveyardState = raw.graveyardState
    this._checkedListItemsPolicy = raw.checkedListItemsPolicy
  }

  save(clean = true): Wire.SettingsEncoded {
    return {
      ...this.saveDirty(clean),
      newListItemPlacement: this._newListItemPlacement,
      graveyardState: this._graveyardState,
      checkedListItemsPolicy: this._checkedListItemsPolicy
    }
  }

  /** The default location to insert new list items. */
  get newListItemPlacement(): NewListItemPlacementValue {
    return this._newListItemPlacement
  }
  set newListItemPlacement(value: NewListItemPlacementValue) {
    this._newListItemPlacement = value
    this._dirty = true
  }

  /** The visibility state for the list graveyard. */
  get graveyardState(): GraveyardStateValue {
    return this._graveyardState
  }
  set graveyardState(value: GraveyardStateValue) {
    this._graveyardState = value
    this._dirty = true
  }

  /** The policy for checked list items. */
  get checkedListItemsPolicy(): CheckedListItemsPolicyValue {
    return this._checkedListItemsPolicy
  }
  set checkedListItemsPolicy(value: CheckedListItemsPolicyValue) {
    this._checkedListItemsPolicy = value
    this._dirty = true
  }
}

const isShareRequest = (action: RoleValue | ShareRequestValue): action is ShareRequestValue =>
  action === ShareRequestValue.Add || action === ShareRequestValue.Remove

/** Represents the collaborators on a {@link TopLevelNode}. */
export class NodeCollaborators extends Element {
  private readonly _collaborators = new Map<string, RoleValue | ShareRequestValue>()

  /** The number of collaborators, pending changes included. */
  get length(): number {
    return this._collaborators.size
  }

  /** Unserialize from the raw `roleInfo` and `shareRequests` lists. */
  load(collaboratorsRaw: unknown, requestsRaw: unknown): Effect.Effect<void, ParseError> {
    return Effect.gen({ self: this }, function*() {
      const collaborators = yield* decodeRoleInfos(collaboratorsRaw)
      const requests = yield* decodeShareRequests(requestsRaw)
      this.assign(collaborators, requests)
    })
  }

  /** @internal */
  assign(collaborators: ReadonlyArray<Wire.RoleInfo>, requests: Wire.ShareRequests): void {
    const last = requests.at(-1)
    this._dirty = Predicate.isBoolean(last) ? last : false
    this._collaborators.clear()
    for (const { email, role } of collaborators) {
      if (Predicate.isString(email) && (role === RoleValue.Owner || role === RoleValue.User)) {
        this._collaborators.set(email, role)
      }
    }
    for (const request of requests) {
      if (!Predicate.isBoolean(request) && request.email !== undefined && request.type !== undefined) {
        this._collaborators.set(request.email, request.type)
      }
    }
  }

  /** Returns the `collaborators` and `shareRequests` lists, in that order. */
  save(clean = true): [collaborators: Array<Wire.RoleInfo>, requests: Wire.ShareRequestsEncoded] {
    const collaborators: Array<Wire.RoleInfo> = []
    const requests: Array<Wire.ShareRequestsEncoded[number]> = []
    for (const [email, action] of this._collaborators) {
      if (isShareRequest(action)) {
        requests.push({ email, type: action })
      } else {
        collaborators.push({ email, role: action, auxiliary_type: "None" })
      }
    }
    if (clean) {
      this._dirty = false
    } else {
      requests.push(this._dirty)
    }
    return [collaborators, requests]
  }

  /** Add a collaborator. */
  add(email: string): void {
    if (!this._collaborators.has(email)) {
      this._collaborators.set(email, ShareRequestValue.Add)
    }
    this._dirty = true
  }

  /** Remove a collaborator. */
  remove(email: string): void {
    const action = this._collaborators.get(email)
    if (action !== undefined) {
      if (action === ShareRequestValue.Add) {
        this._collaborators.delete(email)
      } else {
        this._collaborators.set(email, ShareRequestValue.Remove)
      }
    }
    this._dirty = true
  }

  /** Get the email addresses of all collaborators. */
  all(): Array<string> {
    const out: Array<string> = []
    for (const [email, action] of this._collaborators) {
      if (action !== ShareRequestValue.Remove) {
        out.push(email)
      }
    }
    return out
  }
}

/** Base class for the elements that carry timestamps: nodes and labels. */
export abstract class TimestampedElement extends Element {
  timestamps: NodeTimestamps

  constructor(options?: ElementOptions & { readonly createTime?: DateTime.Utc | undefined }) {
    super(options)
    this.timestamps = new NodeTimestamps({ env: this.env, createTime: options?.createTime })
  }

  /**
   * Mark the node as dirty.
   *
   * @param edited Whether to set the edited time.
   */
  touch(edited = false): void {
    this._dirty = true
    const dt = nowUtc(this.env)
    this.timestamps.updated = dt
    if (edited) {
      this.timestamps.edited = dt
    }
  }

  /** Whether this item is trashed. */
  get trashed(): boolean {
    const trashed = this.timestamps.trashed
    return trashed !== undefined && DateTime.isGreaterThan(trashed, EPOCH)
  }

  /** Mark the item as trashed. */
  trash(): void {
    this.timestamps.trashed = nowUtc(this.env)
  }

  /** Mark the item as untrashed. */
  untrash(): void {
    this.timestamps.trashed = EPOCH
  }

  /** Whether this item is deleted. */
  get deleted(): boolean {
    const deleted = this.timestamps.deleted
    return deleted !== undefined && DateTime.isGreaterThan(deleted, EPOCH)
  }

  /** Mark the item as deleted. */
  delete(): void {
    this.timestamps.deleted = nowUtc(this.env)
  }

  /** Mark the item as undeleted. */
  undelete(): void {
    this.timestamps.deleted = undefined
  }
}

const generateLabelId = (env: NodeEnv, createTime: number): string => {
  let random = ""
  for (let i = 0; i < 12; i++) {
    random += LABEL_ID_ALPHABET[randomInt(env, 0, LABEL_ID_ALPHABET.length - 1)]
  }
  return `tag.${random}.${createTime.toString(16)}`
}

/** Represents a label. */
export class Label extends TimestampedElement {
  id: string
  private _name = ""
  private _merged: DateTime.Utc = EPOCH

  constructor(options?: ElementOptions) {
    const createTime = (options?.env ?? systemEnv).now()
    super({ env: options?.env, createTime: DateTime.makeUnsafe(createTime) })
    this.id = generateLabelId(this.env, createTime)
  }

  /** Unserialize from the raw representation. */
  load(raw: unknown): Effect.Effect<void, ParseError> {
    return Effect.map(decodeLabel(raw), (decoded) => this.assign(decoded))
  }

  /** @internal */
  assign(raw: Wire.Label): void {
    this.loadDirty(raw)
    this.id = raw.mainId
    this._name = raw.name
    this.timestamps.assign(raw.timestamps)
    this._merged = raw.lastMerged ?? EPOCH
  }

  save(clean = true): Wire.LabelEncoded {
    return {
      ...this.saveDirty(clean),
      mainId: this.id,
      name: this._name,
      timestamps: this.timestamps.save(clean),
      lastMerged: formatTimestamp(this._merged)
    }
  }

  /** The label name. */
  get name(): string {
    return this._name
  }
  set name(value: string) {
    this._name = value
    this.touch(true)
  }

  /** The last merge datetime. */
  get merged(): DateTime.Utc {
    return this._merged
  }
  set merged(value: DateTime.Utc) {
    this._merged = value
    this.touch()
  }

  override get dirty(): boolean {
    return super.dirty || this.timestamps.dirty
  }

  override toString(): string {
    return this.name
  }
}

/** Represents the labels on a {@link TopLevelNode}. */
export class NodeLabels extends Element {
  /** A label id maps to `undefined` once the label is removed from the note. */
  private readonly _labels = new Map<string, Label | undefined>()

  /** The number of labels, removed ones included until the next sync. */
  get length(): number {
    return this._labels.size
  }

  /** Unserialize from the raw representation. */
  load(raw: unknown): Effect.Effect<void, ParseError> {
    return Effect.map(decodeLabelRefs(raw), (decoded) => this.assign(decoded))
  }

  /** @internal */
  assign(raw: Wire.LabelRefs): void {
    const last = raw.at(-1)
    this._dirty = Predicate.isBoolean(last) ? last : false
    this._labels.clear()
    for (const rawLabel of raw) {
      if (!Predicate.isBoolean(rawLabel)) {
        this._labels.set(rawLabel.labelId, undefined)
      }
    }
  }

  /**
   * Points every label id at its {@link Label}, once the labels are known.
   *
   * @internal
   */
  hydrate(lookup: (labelId: string) => Label | undefined): void {
    for (const labelId of this._labels.keys()) {
      this._labels.set(labelId, lookup(labelId))
    }
  }

  save(clean = true): Wire.LabelRefsEncoded {
    const out: Array<Wire.LabelRefsEncoded[number]> = []
    for (const [labelId, label] of this._labels) {
      out.push({
        labelId,
        deleted: formatTimestamp(label === undefined ? nowUtc(this.env) : EPOCH)
      })
    }
    if (clean) {
      this._dirty = false
    } else {
      out.push(this._dirty)
    }
    return out
  }

  /** Add a label. */
  add(label: Label): void {
    this._labels.set(label.id, label)
    this._dirty = true
  }

  /**
   * Remove a label. Does nothing if the label is not there.
   *
   * gkeepapi marks the container changed either way. `Keep.deleteLabel`
   * removes the label from every note, so there deleting any label sends
   * every note of the account to the server again.
   */
  remove(label: Label): void {
    if (this._labels.get(label.id) !== undefined) {
      this._labels.set(label.id, undefined)
      this._dirty = true
    }
  }

  /** Get a label by id. */
  get(labelId: string): Label | undefined {
    return this._labels.get(labelId)
  }

  /** Get all labels. */
  all(): Array<Label> {
    return Array.from(this._labels.values()).filter((label) => label !== undefined)
  }
}

const generateNodeId = (env: NodeEnv, createTime: number): string =>
  `${createTime.toString(16)}.${randomHex(env, 16)}`

/** Options for constructing a {@link Node}. */
export interface NodeOptions extends ElementOptions {
  readonly id?: string | undefined
  readonly parentId?: string | undefined
}

/** Decodes a raw node, after checking it for a merge conflict. */
const decodeNodeWith = <A extends Wire.Node>(
  raw: unknown,
  decode: (raw: unknown) => Effect.Effect<A, ParseError>
): Effect.Effect<A, ParseError | MergeError> =>
  Effect.gen(function*() {
    if (Predicate.hasProperty(raw, "mergeConflict")) {
      return yield* new MergeError({ raw })
    }
    const decoded = yield* decode(raw)
    if (decoded.kind !== "notes#node") {
      yield* Effect.logWarning(`Unknown node kind: ${decoded.kind}`)
    }
    return decoded
  })

/** Node base class. */
export class Node extends TimestampedElement {
  /** The node this one is attached to, once it is part of a tree. */
  parent: Node | undefined = undefined
  id: string
  /** The id the server assigned. Undefined until the node is synced. */
  serverId: string | undefined = undefined
  parentId: string | undefined
  readonly type: NodeType
  settings: NodeSettings
  annotations: NodeAnnotations
  protected _sort: number | string
  protected _version: number | string | undefined = undefined
  protected _text = ""
  protected readonly _children = new Map<string, Node>()
  /** Set when the raw data has `moved`, in which case no `baseVersion` is sent. */
  protected _moved = false

  constructor(options: NodeOptions & { readonly type: NodeType }) {
    const createTime = (options.env ?? systemEnv).now()
    super({ env: options.env, createTime: DateTime.makeUnsafe(createTime) })
    this.id = options.id ?? generateNodeId(this.env, createTime)
    this.parentId = options.parentId
    this.type = options.type
    this._sort = randomSortValue(this.env)
    this.settings = new NodeSettings({ env: this.env })
    this.annotations = new NodeAnnotations({ env: this.env })
  }

  /** Unserialize from the raw representation. */
  load(raw: unknown): Effect.Effect<void, ParseError | MergeError> {
    return Effect.map(decodeNodeWith(raw, decodeNode), (decoded) => this.assign(decoded))
  }

  /** @internal */
  assign(raw: Wire.Node): void {
    this.loadDirty(raw)
    this.id = raw.id
    this.serverId = raw.serverId ?? this.serverId
    this.parentId = raw.parentId ?? undefined
    this._sort = raw.sortValue ?? this.sort
    this._version = raw.baseVersion ?? this._version
    this._text = raw.text ?? this._text
    this.timestamps.assign(raw.timestamps)
    this.settings.assign(raw.nodeSettings)
    this.annotations.assign(raw.annotationsGroup)
  }

  /**
   * Takes over what the server assigned to the node, without its content. For
   * a node that changed locally while a sync was in flight: see `Keep.sync`.
   *
   * @param sent Whether `raw` answers a version of this node that was sent, in
   * which case it carries the version the local changes now build on.
   * @internal
   */
  acknowledge(raw: Wire.NodeHeader, sent: boolean): void {
    if (Predicate.isString(raw.serverId)) {
      this.serverId = raw.serverId
    }
    if (sent && (Predicate.isString(raw.baseVersion) || Predicate.isNumber(raw.baseVersion))) {
      this._version = raw.baseVersion
    }
  }

  save(clean = true): Wire.NodeEncoded {
    return {
      ...this.saveDirty(clean),
      id: this.id,
      kind: "notes#node",
      type: this.type,
      parentId: orNull(this.parentId),
      sortValue: this._sort,
      ...(!this._moved && this._version !== undefined ? { baseVersion: this._version } : {}),
      text: this._text,
      ...(this.serverId !== undefined ? { serverId: this.serverId } : {}),
      timestamps: this.timestamps.save(clean),
      nodeSettings: this.settings.save(clean),
      annotationsGroup: this.annotations.save(clean)
    }
  }

  /** The sort id. */
  get sort(): number {
    return Number(this._sort)
  }
  set sort(value: number) {
    this._sort = value
    this.touch()
  }

  /** The node version. */
  get version(): number | string | undefined {
    return this._version
  }

  /** The text value. */
  get text(): string {
    return this._text
  }
  set text(value: string) {
    this._text = value
    this.touch(true)
  }

  /** Get all children. */
  get children(): Array<Node> {
    return Array.from(this._children.values())
  }

  /** Get the child node with the given id. */
  get(nodeId: string): Node | undefined {
    return this._children.get(nodeId)
  }

  /**
   * Add a new child node.
   *
   * @param dirty Whether this node should be marked dirty.
   */
  append<N extends Node>(node: N, dirty = true): N {
    this._children.set(node.id, node)
    node.parent = this
    if (dirty) {
      this.touch()
    }
    return node
  }

  /**
   * Remove the given child node.
   *
   * @param dirty Whether this node should be marked dirty.
   */
  remove(node: Node, dirty = true): void {
    const child = this._children.get(node.id)
    if (child !== undefined) {
      child.parent = undefined
      this._children.delete(node.id)
    }
    if (dirty) {
      this.touch()
    }
  }

  /** Whether this node is yet to be persisted to the server. */
  get isNew(): boolean {
    return this.serverId === undefined
  }

  override get dirty(): boolean {
    return (
      super.dirty ||
      this.timestamps.dirty ||
      this.annotations.dirty ||
      this.settings.dirty ||
      this.children.some((node) => node.dirty)
    )
  }
}

/** Internal root node. All notes and lists are its children. */
export class Root extends Node {
  static readonly ID = "root"

  constructor(options?: ElementOptions) {
    // The root is never serialized, so the type is only a placeholder.
    super({ env: options?.env, id: Root.ID, type: NodeType.Note })
  }

  override get dirty(): boolean {
    return false
  }
}

/** Top level node base class: a note or a list. */
export class TopLevelNode extends Node {
  labels: NodeLabels
  collaborators: NodeCollaborators
  protected _color: ColorValue = ColorValue.White
  protected _archived = false
  protected _pinned = false
  protected _title = ""

  constructor(options: Omit<NodeOptions, "parentId"> & { readonly type: NodeType }) {
    super({ ...options, parentId: Root.ID })
    this.labels = new NodeLabels({ env: this.env })
    this.collaborators = new NodeCollaborators({ env: this.env })
  }

  override load(raw: unknown): Effect.Effect<void, ParseError | MergeError> {
    return Effect.map(decodeNodeWith(raw, decodeTopLevelNode), (decoded) => this.assign(decoded))
  }

  /** @internal */
  override assign(raw: Wire.TopLevelNode): void {
    super.assign(raw)
    this._color = raw.color ?? ColorValue.White
    this._archived = raw.isArchived ?? false
    this._pinned = raw.isPinned ?? false
    this._title = raw.title ?? ""
    this.labels.assign(raw.labelIds ?? [])
    // gkeepapi reads `roleInfo` but writes `collaborators`, which loses the
    // collaborators of a restored state. Fall back to what `save` wrote.
    this.collaborators.assign(
      raw.roleInfo ?? Option.getOrElse(decodeSavedCollaborators(raw.collaborators), () => []),
      raw.shareRequests ?? []
    )
    this._moved = raw.moved !== undefined
  }

  override save(clean = true): Wire.TopLevelNodeEncoded {
    const base = super.save(clean)
    const labels = this.labels.save(clean)
    const [collaborators, requests] = this.collaborators.save(clean)
    return {
      ...base,
      color: this._color,
      isArchived: this._archived,
      isPinned: this._pinned,
      title: this._title,
      ...(labels.length > 0 ? { labelIds: labels } : {}),
      collaborators,
      ...(requests.length > 0 ? { shareRequests: requests } : {})
    }
  }

  /** The node color. */
  get color(): ColorValue {
    return this._color
  }
  set color(value: ColorValue) {
    this._color = value
    this.touch(true)
  }

  /** Whether this node is archived. */
  get archived(): boolean {
    return this._archived
  }
  set archived(value: boolean) {
    this._archived = value
    this.touch()
  }

  /** Whether this node is pinned. */
  get pinned(): boolean {
    return this._pinned
  }
  set pinned(value: boolean) {
    this._pinned = value
    this.touch()
  }

  /** The title. */
  get title(): string {
    return this._title
  }
  set title(value: string) {
    this._title = value
    this.touch(true)
  }

  /** The Google Keep url for this node. */
  get url(): string {
    return `https://keep.google.com/u/0/#${this.type}/${this.id}`
  }

  override get dirty(): boolean {
    return super.dirty || this.labels.dirty || this.collaborators.dirty
  }

  /** Get all media blobs. */
  get blobs(): Array<Blob> {
    return this.children.filter((node) => node instanceof Blob)
  }

  /** Get all image blobs. */
  get images(): Array<Blob> {
    return this.blobs.filter((blob) => blob.blob instanceof NodeImage)
  }

  /** Get all drawing blobs. */
  get drawings(): Array<Blob> {
    return this.blobs.filter((blob) => blob.blob instanceof NodeDrawing)
  }

  /** Get all audio blobs. */
  get audio(): Array<Blob> {
    return this.blobs.filter((blob) => blob.blob instanceof NodeAudio)
  }
}

/** Options for constructing a {@link ListItem}. */
export interface ListItemOptions extends NodeOptions {
  readonly parentServerId?: string | undefined
  readonly superListItemId?: string | undefined
}

/**
 * Represents a Google Keep list item.
 *
 * Interestingly enough, a {@link Note} stores its content in a single child
 * `ListItem`.
 */
export class ListItem extends Node {
  /** The item this one is indented under. */
  parentItem: ListItem | undefined = undefined
  parentServerId: string | undefined
  /**
   * The id of the item this one is indented under. An empty string means the
   * item was dedented, which is how that is sent to the server.
   */
  superListItemId: string | undefined
  prevSuperListItemId: string | undefined = undefined
  private readonly _subitems = new Map<string, ListItem>()
  private _checked = false

  constructor(options?: ListItemOptions) {
    super({ ...options, type: NodeType.ListItem })
    this.parentServerId = options?.parentServerId
    this.superListItemId = options?.superListItemId
  }

  override load(raw: unknown): Effect.Effect<void, ParseError | MergeError> {
    return Effect.map(decodeNodeWith(raw, decodeListItem), (decoded) => this.assign(decoded))
  }

  /** @internal */
  override assign(raw: Wire.ListItem): void {
    super.assign(raw)
    this.prevSuperListItemId = this.superListItemId
    this.superListItemId = raw.superListItemId || undefined
    this._checked = raw.checked ?? false
  }

  override save(clean = true): Wire.ListItemEncoded {
    return {
      ...super.save(clean),
      parentServerId: orNull(this.parentServerId),
      superListItemId: orNull(this.superListItemId),
      checked: this._checked
    }
  }

  /**
   * Add a new sub item to the list. Fails with an `InvalidError` unless this
   * item is already attached to a list.
   *
   * @param sort Item id for sorting, or a placement policy.
   */
  add(
    text: string,
    checked = false,
    sort?: NewListItemPlacementValue | number
  ): Effect.Effect<ListItem, InvalidError> {
    return Effect.suspend(() => {
      const parent = this.parent
      if (!(parent instanceof List)) {
        return Effect.fail(new InvalidError({ message: "Item has no parent" }))
      }
      const node = parent.add(text, checked, sort)
      this.indent(node)
      return Effect.succeed(node)
    })
  }

  /**
   * Indent an item. Does nothing if the target has subitems.
   *
   * @param dirty Whether the node should be marked dirty.
   */
  indent(node: ListItem, dirty = true): void {
    if (node.subitems.length > 0) {
      return
    }
    this._subitems.set(node.id, node)
    node.superListItemId = this.id
    node.parentItem = this
    if (dirty) {
      node.touch(true)
    }
  }

  /**
   * Dedent an item. Does nothing if the target is not indented under this item.
   *
   * @param dirty Whether the node should be marked dirty.
   */
  dedent(node: ListItem, dirty = true): void {
    if (!this._subitems.has(node.id)) {
      return
    }
    this._subitems.delete(node.id)
    node.superListItemId = ""
    node.parentItem = undefined
    if (dirty) {
      node.touch(true)
    }
  }

  /** Get the subitems of this item, sorted. */
  get subitems(): Array<ListItem> {
    return List.sortedItems(this._subitems.values())
  }

  /** Whether this item is indented. */
  get indented(): boolean {
    return this.parentItem !== undefined
  }

  /** Whether this item is checked. */
  get checked(): boolean {
    return this._checked
  }
  set checked(value: boolean) {
    this._checked = value
    this.touch(true)
  }

  override toString(): string {
    return `${this.indented ? "  " : ""}${this.checked ? "☑" : "☐"} ${this.text}`
  }
}

/** Represents a Google Keep note. */
export class Note extends TopLevelNode {
  constructor(options?: Omit<NodeOptions, "parentId">) {
    super({ ...options, type: NodeType.Note })
  }

  private textNode(): ListItem | undefined {
    for (const child of this._children.values()) {
      if (child instanceof ListItem) {
        return child
      }
    }
    return undefined
  }

  /** The text of the note, which lives in its first list item. */
  override get text(): string {
    return this.textNode()?.text ?? this._text
  }
  override set text(value: string) {
    let node = this.textNode()
    if (node === undefined) {
      node = new ListItem({ env: this.env, parentId: this.id })
      this.append(node, true)
    }
    node.text = value
    this.touch(true)
  }

  override toString(): string {
    return `${this.title}\n${this.text}`
  }
}

/** The sort key of a list item: its parent's sort value first, if it is indented. */
const sortKey = (item: ListItem): ReadonlyArray<number> =>
  item.parentItem !== undefined ? [item.parentItem.sort, item.sort] : [item.sort]

/** Compares sort keys element by element. A key sorts after its own prefix's extensions. */
const compareSortKeys = (a: ReadonlyArray<number>, b: ReadonlyArray<number>): number => {
  const length = Math.max(a.length, b.length)
  for (let i = 0; i < length; i++) {
    const x = a[i]
    const y = b[i]
    if (x !== y) {
      if (x === undefined) return 1
      if (y === undefined) return -1
      return x - y
    }
  }
  return 0
}

/** Represents a Google Keep list. */
export class List extends TopLevelNode {
  /** The gap left between the sort values of neighbouring items. */
  static readonly SORT_DELTA = 10000

  /** Orders list items alphabetically by their text. */
  static readonly byText: Order.Order<ListItem> = Order.mapInput(Order.String, (item: ListItem) => item.text)

  constructor(options?: Omit<NodeOptions, "parentId">) {
    super({ ...options, type: NodeType.List })
  }

  /**
   * Add a new item to the list.
   *
   * @param sort Item id for sorting, or a placement policy.
   */
  add(text: string, checked = false, sort?: NewListItemPlacementValue | number): ListItem {
    const node = new ListItem({ env: this.env, parentId: this.id, parentServerId: this.serverId })
    node.checked = checked
    node.text = text

    const items = this.items
    if (Predicate.isNumber(sort)) {
      node.sort = sort
    } else if (sort !== undefined && items.length > 0) {
      const sorts = items.map((item) => item.sort)
      node.sort = sort === NewListItemPlacementValue.Bottom
        ? Math.min(...sorts) - List.SORT_DELTA
        : Math.max(...sorts) + List.SORT_DELTA
    }

    this.append(node, true)
    this.touch(true)
    return node
  }

  /** The list rendered as text, one line per item. */
  override get text(): string {
    return this.items.map(String).join("\n")
  }

  /** Sorts list items the way Keep displays them, taking indentation into account. */
  static sortedItems(items: Iterable<ListItem>): Array<ListItem> {
    return Array.from(items).sort((a, b) => compareSortKeys(sortKey(b), sortKey(a)))
  }

  private filterItems(checked?: boolean): Array<ListItem> {
    return this.children.filter((node): node is ListItem =>
      node instanceof ListItem && !node.deleted && (checked === undefined || node.checked === checked)
    )
  }

  /**
   * Sort list items in place. By default the items are alphabetized, but any
   * `Order` can be given, for example `Order.flip(List.byText)` to reverse it.
   */
  sortItems(order: Order.Order<ListItem> = List.byText): void {
    const sorted = this.filterItems().sort(order)
    let sortValue = randomSortValue(this.env)
    for (const node of sorted) {
      node.sort = sortValue
      sortValue -= List.SORT_DELTA
    }
  }

  override toString(): string {
    return [this.title, ...this.items.map(String)].join("\n")
  }

  /** Get all list items. */
  get items(): Array<ListItem> {
    return List.sortedItems(this.filterItems())
  }

  /** Get all checked list items. */
  get checked(): Array<ListItem> {
    return List.sortedItems(this.filterItems(true))
  }

  /** Get all unchecked list items. */
  get unchecked(): Array<ListItem> {
    return List.sortedItems(this.filterItems(false))
  }
}

/** Represents a blob descriptor. */
export abstract class NodeBlob extends Element {
  blobId: string | undefined = undefined
  abstract readonly type: BlobType
  protected _mediaId: string | undefined = undefined
  protected _mimetype: string | undefined = ""

  /** Unserialize from the raw representation. */
  abstract load(raw: unknown): Effect.Effect<void, ParseError>

  abstract override save(clean?: boolean): Wire.AnyNodeBlobEncoded

  protected assignBase(raw: Wire.NodeBlob): void {
    this.loadDirty(raw)
    this.blobId = raw.blob_id ?? undefined
    this._mediaId = raw.media_id ?? undefined
    this._mimetype = raw.mimetype ?? undefined
  }

  protected saveBase(clean: boolean) {
    return {
      ...this.saveDirty(clean),
      kind: "notes#blob",
      type: this.type,
      ...(this.blobId !== undefined ? { blob_id: this.blobId } : {}),
      ...(this._mediaId !== undefined ? { media_id: this._mediaId } : {}),
      mimetype: orNull(this._mimetype)
    }
  }

  /** The MIME type of the media. */
  get mimetype(): string | undefined {
    return this._mimetype
  }
}

/** Represents an audio blob. */
export class NodeAudio extends NodeBlob {
  readonly type = BlobType.Audio
  private _length: number | string | undefined = undefined

  load(raw: unknown): Effect.Effect<void, ParseError> {
    return Effect.map(decodeNodeAudio(raw), (decoded) => this.assign(decoded))
  }

  /** @internal */
  assign(raw: Wire.NodeAudio): void {
    this.assignBase(raw)
    this._length = raw.length ?? undefined
  }

  save(clean = true): Wire.NodeAudioEncoded {
    return {
      ...this.saveBase(clean),
      ...(this._length !== undefined ? { length: this._length } : {})
    }
  }

  /** The length of the audio clip. */
  get length(): number | undefined {
    return toNumber(this._length)
  }
}

/** Represents an image blob. */
export class NodeImage extends NodeBlob {
  readonly type = BlobType.Image
  private _isUploaded = false
  private _width: number | string | undefined = 0
  private _height: number | string | undefined = 0
  private _byteSize: number | string | undefined = 0
  private _extractedText: string | undefined = ""
  private _extractionStatus: number | string | undefined = ""

  load(raw: unknown): Effect.Effect<void, ParseError> {
    return Effect.map(decodeNodeImage(raw), (decoded) => this.assign(decoded))
  }

  /** @internal */
  assign(raw: Wire.NodeImage): void {
    this.assignBase(raw)
    this._isUploaded = raw.is_uploaded ?? false
    this._width = raw.width ?? undefined
    this._height = raw.height ?? undefined
    this._byteSize = raw.byte_size ?? undefined
    this._extractedText = raw.extracted_text ?? undefined
    this._extractionStatus = raw.extraction_status ?? undefined
  }

  save(clean = true): Wire.NodeImageEncoded {
    return {
      ...this.saveBase(clean),
      width: orNull(this._width),
      height: orNull(this._height),
      byte_size: orNull(this._byteSize),
      extracted_text: orNull(this._extractedText),
      extraction_status: orNull(this._extractionStatus)
    }
  }

  /** Whether the image finished uploading. */
  get isUploaded(): boolean {
    return this._isUploaded
  }

  /** The width of the image. */
  get width(): number | undefined {
    return toNumber(this._width)
  }

  /** The height of the image. */
  get height(): number | undefined {
    return toNumber(this._height)
  }

  /** The size of the image in bytes. */
  get byteSize(): number | undefined {
    return toNumber(this._byteSize)
  }

  /** The text extracted from the image. */
  get extractedText(): string | undefined {
    return this._extractedText
  }
}

/** Represents information about a drawing blob. */
export class NodeDrawingInfo extends Element {
  drawingId = ""
  snapshot: NodeImage
  private _snapshotFingerprint = ""
  private _thumbnailGeneratedTime: DateTime.Utc = EPOCH
  private _inkHash = ""
  private _snapshotProtoFprint = ""

  constructor(options?: ElementOptions) {
    super(options)
    this.snapshot = new NodeImage({ env: this.env })
  }

  /** Unserialize from the raw representation. */
  load(raw: unknown): Effect.Effect<void, ParseError> {
    return Effect.map(decodeNodeDrawingInfo(raw), (decoded) => this.assign(decoded))
  }

  /** @internal */
  assign(raw: Wire.NodeDrawingInfo): void {
    this.loadDirty(raw)
    this.drawingId = raw.drawingId
    this.snapshot.assign(raw.snapshotData)
    this._snapshotFingerprint = raw.snapshotFingerprint ?? this._snapshotFingerprint
    this._thumbnailGeneratedTime = raw.thumbnailGeneratedTime ?? EPOCH
    this._inkHash = raw.inkHash ?? ""
    this._snapshotProtoFprint = raw.snapshotProtoFprint ?? this._snapshotProtoFprint
  }

  save(clean = true): Wire.NodeDrawingInfoEncoded {
    return {
      ...this.saveDirty(clean),
      drawingId: this.drawingId,
      snapshotData: this.snapshot.save(clean),
      snapshotFingerprint: this._snapshotFingerprint,
      thumbnailGeneratedTime: formatTimestamp(this._thumbnailGeneratedTime),
      inkHash: this._inkHash,
      snapshotProtoFprint: this._snapshotProtoFprint
    }
  }
}

/** Represents a drawing blob. */
export class NodeDrawing extends NodeBlob {
  readonly type = BlobType.Drawing
  private _extractedText: string | undefined = ""
  private _extractionStatus: number | string | undefined = ""
  private _drawingInfo: NodeDrawingInfo | undefined = undefined

  load(raw: unknown): Effect.Effect<void, ParseError> {
    return Effect.map(decodeNodeDrawing(raw), (decoded) => this.assign(decoded))
  }

  /** @internal */
  assign(raw: Wire.NodeDrawing): void {
    this.assignBase(raw)
    this._extractedText = raw.extracted_text ?? undefined
    this._extractionStatus = raw.extraction_status ?? undefined
    if (raw.drawingInfo === undefined) {
      this._drawingInfo = undefined
    } else {
      this._drawingInfo = new NodeDrawingInfo({ env: this.env })
      this._drawingInfo.assign(raw.drawingInfo)
    }
  }

  save(clean = true): Wire.NodeDrawingEncoded {
    return {
      ...this.saveBase(clean),
      extracted_text: orNull(this._extractedText),
      extraction_status: orNull(this._extractionStatus),
      ...(this._drawingInfo !== undefined ? { drawingInfo: this._drawingInfo.save(clean) } : {})
    }
  }

  /** Details about the drawing, including its id and a snapshot image. */
  get drawingInfo(): NodeDrawingInfo | undefined {
    return this._drawingInfo
  }

  /** The text extracted from the drawing. */
  get extractedText(): string {
    return this._drawingInfo?.snapshot.extractedText ?? ""
  }
}

const decodeBlobHeader = Schema.decodeUnknownOption(Wire.BlobHeader)

/** Represents a Google Keep blob: an attachment on a note. */
export class Blob extends Node {
  blob: NodeBlob | undefined = undefined

  constructor(options?: NodeOptions) {
    super({ ...options, type: NodeType.Blob })
  }

  /**
   * Construct a blob descriptor from its raw representation. Returns `None`
   * when there is no descriptor or it is of an unknown type.
   */
  static fromJson(raw: unknown, options?: ElementOptions): Effect.Effect<Option.Option<NodeBlob>, ParseError> {
    return Effect.gen(function*() {
      const header = decodeBlobHeader(raw)
      if (Option.isNone(header) || header.value.type === undefined || header.value.type === null) {
        return Option.none()
      }
      const type = header.value.type
      const blob = type === BlobType.Audio
        ? new NodeAudio(options)
        : type === BlobType.Image
        ? new NodeImage(options)
        : type === BlobType.Drawing
        ? new NodeDrawing(options)
        : undefined
      if (blob === undefined) {
        yield* Effect.logWarning(`Unknown blob type: ${String(type)}`)
        return Option.none()
      }
      yield* blob.load(raw)
      return Option.some<NodeBlob>(blob)
    })
  }

  override load(raw: unknown): Effect.Effect<void, ParseError | MergeError> {
    return Effect.gen({ self: this }, function*() {
      const decoded = yield* decodeNodeWith(raw, decodeBlob)
      const blob = yield* Blob.fromJson(decoded.blob, this)
      this.assign(decoded)
      this.blob = Option.getOrUndefined(blob)
    })
  }

  override save(clean = true): Wire.BlobEncoded {
    return {
      ...super.save(clean),
      ...(this.blob !== undefined ? { blob: this.blob.save(clean) } : {})
    }
  }
}

/**
 * Construct a node from its raw representation. Returns `None` for a node of
 * an unknown type.
 */
export const fromJson = (
  raw: unknown,
  options?: ElementOptions
): Effect.Effect<Option.Option<Node>, ParseError | MergeError> =>
  Effect.gen(function*() {
    const type = Predicate.hasProperty(raw, "type") ? raw.type : undefined
    const node = type === NodeType.Note
      ? new Note(options)
      : type === NodeType.List
      ? new List(options)
      : type === NodeType.ListItem
      ? new ListItem(options)
      : type === NodeType.Blob
      ? new Blob(options)
      : undefined
    if (node === undefined) {
      yield* Effect.logWarning(`Unknown node type: ${String(type)}`)
      return Option.none()
    }
    yield* node.load(raw)
    return Option.some<Node>(node)
  })
