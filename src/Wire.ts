/**
 * The Google Keep wire format: the enums the API uses and Schemas for every
 * JSON structure this library reads from the server or from a saved state.
 *
 * The decoded side of these schemas is what the {@link ./Node.ts} classes load
 * from, the encoded side is what their `save` methods produce. The format is
 * deliberately identical to the one the Python `gkeepapi` uses, including for
 * `Keep.dump` / `Keep.restore`, so state files are interchangeable.
 */
import { Schema } from "effect"

const enumType = <const A extends Record<string, string>>(values: A): A => values

/** Valid note types. */
export const NodeType = enumType({
  /** A Note */
  Note: "NOTE",
  /** A List */
  List: "LIST",
  /** A List item */
  ListItem: "LIST_ITEM",
  /** A blob (attachment) */
  Blob: "BLOB"
})
export type NodeType = (typeof NodeType)[keyof typeof NodeType]

/** Valid blob types. */
export const BlobType = enumType({
  Audio: "AUDIO",
  Image: "IMAGE",
  Drawing: "DRAWING"
})
export type BlobType = (typeof BlobType)[keyof typeof BlobType]

/** Valid note colors. */
export const ColorValue = enumType({
  White: "DEFAULT",
  Red: "RED",
  Orange: "ORANGE",
  Yellow: "YELLOW",
  Green: "GREEN",
  Teal: "TEAL",
  Blue: "BLUE",
  DarkBlue: "CERULEAN",
  Purple: "PURPLE",
  Pink: "PINK",
  Brown: "BROWN",
  Gray: "GRAY"
})
export type ColorValue = (typeof ColorValue)[keyof typeof ColorValue]

/** Valid note categories. */
export const CategoryValue = enumType({
  Books: "BOOKS",
  Food: "FOOD",
  Movies: "MOVIES",
  Music: "MUSIC",
  Places: "PLACES",
  Quotes: "QUOTES",
  Travel: "TRAVEL",
  TV: "TV"
})
export type CategoryValue = (typeof CategoryValue)[keyof typeof CategoryValue]

/** Valid task suggestion categories. */
export const SuggestValue = enumType({
  GroceryItem: "GROCERY_ITEM"
})
export type SuggestValue = (typeof SuggestValue)[keyof typeof SuggestValue]

/** Target location to put new list items. */
export const NewListItemPlacementValue = enumType({
  Top: "TOP",
  Bottom: "BOTTOM"
})
export type NewListItemPlacementValue = (typeof NewListItemPlacementValue)[keyof typeof NewListItemPlacementValue]

/** Visibility setting for the graveyard. */
export const GraveyardStateValue = enumType({
  Expanded: "EXPANDED",
  Collapsed: "COLLAPSED"
})
export type GraveyardStateValue = (typeof GraveyardStateValue)[keyof typeof GraveyardStateValue]

/** Movement setting for checked list items. */
export const CheckedListItemsPolicyValue = enumType({
  Default: "DEFAULT",
  Graveyard: "GRAVEYARD"
})
export type CheckedListItemsPolicyValue =
  (typeof CheckedListItemsPolicyValue)[keyof typeof CheckedListItemsPolicyValue]

/** Collaborator change type. */
export const ShareRequestValue = enumType({
  /** Grant access. */
  Add: "WR",
  /** Remove access. */
  Remove: "RM"
})
export type ShareRequestValue = (typeof ShareRequestValue)[keyof typeof ShareRequestValue]

/** Collaborator role type. */
export const RoleValue = enumType({
  /** Note owner. */
  Owner: "O",
  /** Note collaborator. */
  User: "W"
})
export type RoleValue = (typeof RoleValue)[keyof typeof RoleValue]

const optional = Schema.optionalKey
const nullish = <S extends Schema.Top>(schema: S) => Schema.optionalKey(Schema.NullOr(schema))

/**
 * A Keep timestamp: `2020-02-27T04:14:18.261Z`, decoded to a `DateTime.Utc`.
 *
 * The server sends millisecond precision and this library writes the same.
 * The Python client writes microseconds, which are accepted (and truncated).
 */
export const Timestamp = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/)),
  Schema.decodeTo(Schema.DateTimeUtcFromString)
)

/** Values the API sends either as a JSON number or as a decimal string. */
const NumberLike = Schema.Union([Schema.Number, Schema.String])

export const Timestamps = Schema.Struct({
  _dirty: optional(Schema.Boolean),
  kind: optional(Schema.Unknown),
  created: optional(Timestamp),
  deleted: optional(Timestamp),
  trashed: optional(Timestamp),
  updated: Timestamp,
  userEdited: optional(Timestamp)
})
export type Timestamps = typeof Timestamps.Type
export type TimestampsEncoded = typeof Timestamps.Encoded

export const Settings = Schema.Struct({
  _dirty: optional(Schema.Boolean),
  newListItemPlacement: Schema.Enum(NewListItemPlacementValue),
  graveyardState: Schema.Enum(GraveyardStateValue),
  checkedListItemsPolicy: Schema.Enum(CheckedListItemsPolicyValue)
})
export type Settings = typeof Settings.Type
export type SettingsEncoded = typeof Settings.Encoded

export const WebLink = Schema.Struct({
  title: nullish(Schema.String),
  url: Schema.String,
  imageUrl: nullish(Schema.String),
  provenanceUrl: Schema.String,
  description: nullish(Schema.String)
})

export const TopicCategory = Schema.Struct({
  category: Schema.Enum(CategoryValue)
})

export const TaskAssist = Schema.Struct({
  suggestType: Schema.NullOr(Schema.String)
})

const annotationFields = {
  _dirty: optional(Schema.Boolean),
  id: nullish(Schema.String)
}

export const WebLinkAnnotation = Schema.Struct({ ...annotationFields, webLink: WebLink })
export type WebLinkAnnotation = typeof WebLinkAnnotation.Type

export const CategoryAnnotation = Schema.Struct({ ...annotationFields, topicCategory: TopicCategory })
export type CategoryAnnotation = typeof CategoryAnnotation.Type

export const TaskAssistAnnotation = Schema.Struct({ ...annotationFields, taskAssist: TaskAssist })
export type TaskAssistAnnotation = typeof TaskAssistAnnotation.Type

/** The entries are annotations themselves, keyed by their kind (`webLink`, ...). */
export const ContextAnnotation = Schema.Struct({
  ...annotationFields,
  context: Schema.Record(Schema.String, Schema.Unknown)
})
export type ContextAnnotation = typeof ContextAnnotation.Type

/**
 * An annotation of a kind this library does not model. It is kept verbatim so
 * that syncing a note back up does not drop it.
 */
export const UnknownAnnotation = Schema.Record(Schema.String, Schema.Unknown)
export type UnknownAnnotation = typeof UnknownAnnotation.Type

/** The members are tried in order, mirroring the precedence gkeepapi uses. */
export const Annotation = Schema.Union([
  WebLinkAnnotation,
  CategoryAnnotation,
  TaskAssistAnnotation,
  ContextAnnotation,
  UnknownAnnotation
])
export type Annotation = typeof Annotation.Type
export type AnnotationEncoded = typeof Annotation.Encoded

export const AnnotationsGroup = Schema.Struct({
  _dirty: optional(Schema.Boolean),
  kind: optional(Schema.Unknown),
  annotations: optional(Schema.Array(Annotation))
})
export type AnnotationsGroup = typeof AnnotationsGroup.Type
export type AnnotationsGroupEncoded = typeof AnnotationsGroup.Encoded

export const Label = Schema.Struct({
  _dirty: optional(Schema.Boolean),
  mainId: Schema.String,
  name: Schema.String,
  timestamps: Timestamps,
  lastMerged: optional(Timestamp)
})
export type Label = typeof Label.Type
export type LabelEncoded = typeof Label.Encoded

export const LabelRef = Schema.Struct({
  labelId: Schema.String,
  // Written, but never read.
  deleted: optional(Schema.Unknown)
})

/**
 * The labels on a note. A saved state appends the container's dirty flag as a
 * trailing boolean, a quirk inherited from gkeepapi's state format.
 */
export const LabelRefs = Schema.Array(Schema.Union([LabelRef, Schema.Boolean]))
export type LabelRefs = typeof LabelRefs.Type
export type LabelRefsEncoded = typeof LabelRefs.Encoded

/**
 * A collaborator. The fields are not validated here: an entry without an
 * email or with a role this library does not know is skipped when loading,
 * and should not fail the sync it arrives in.
 */
export const RoleInfo = Schema.Struct({
  email: optional(Schema.Unknown),
  role: optional(Schema.Unknown),
  auxiliary_type: optional(Schema.Unknown)
})
export type RoleInfo = typeof RoleInfo.Type

export const ShareRequest = Schema.Struct({
  email: optional(Schema.String),
  type: optional(Schema.Enum(ShareRequestValue))
})

/** Pending collaborator changes, with the same trailing dirty flag as {@link LabelRefs}. */
export const ShareRequests = Schema.Array(Schema.Union([ShareRequest, Schema.Boolean]))
export type ShareRequests = typeof ShareRequests.Type
export type ShareRequestsEncoded = typeof ShareRequests.Encoded

const blobFields = {
  _dirty: optional(Schema.Boolean),
  kind: optional(Schema.Unknown),
  type: Schema.Enum(BlobType),
  blob_id: nullish(Schema.String),
  media_id: nullish(Schema.String),
  mimetype: nullish(Schema.String)
}

/** The fields shared by every blob descriptor. */
export const NodeBlob = Schema.Struct(blobFields)
export type NodeBlob = typeof NodeBlob.Type

export const NodeAudio = Schema.Struct({
  ...blobFields,
  length: nullish(NumberLike)
})
export type NodeAudio = typeof NodeAudio.Type
export type NodeAudioEncoded = typeof NodeAudio.Encoded

export const NodeImage = Schema.Struct({
  ...blobFields,
  is_uploaded: nullish(Schema.Boolean),
  width: nullish(NumberLike),
  height: nullish(NumberLike),
  byte_size: nullish(NumberLike),
  extracted_text: nullish(Schema.String),
  extraction_status: nullish(NumberLike)
})
export type NodeImage = typeof NodeImage.Type
export type NodeImageEncoded = typeof NodeImage.Encoded

export const NodeDrawingInfo = Schema.Struct({
  _dirty: optional(Schema.Boolean),
  drawingId: Schema.String,
  snapshotData: NodeImage,
  snapshotFingerprint: optional(Schema.String),
  thumbnailGeneratedTime: optional(Timestamp),
  inkHash: optional(Schema.String),
  snapshotProtoFprint: optional(Schema.String)
})
export type NodeDrawingInfo = typeof NodeDrawingInfo.Type
export type NodeDrawingInfoEncoded = typeof NodeDrawingInfo.Encoded

export const NodeDrawing = Schema.Struct({
  ...blobFields,
  extracted_text: nullish(Schema.String),
  extraction_status: nullish(NumberLike),
  drawingInfo: optional(NodeDrawingInfo)
})
export type NodeDrawing = typeof NodeDrawing.Type
export type NodeDrawingEncoded = typeof NodeDrawing.Encoded

export type AnyNodeBlobEncoded = NodeAudioEncoded | NodeImageEncoded | NodeDrawingEncoded

const nodeFields = {
  _dirty: optional(Schema.Boolean),
  id: Schema.String,
  kind: Schema.String,
  type: Schema.Enum(NodeType),
  parentId: Schema.NullOr(Schema.String),
  sortValue: optional(NumberLike),
  baseVersion: optional(NumberLike),
  text: nullish(Schema.String),
  serverId: optional(Schema.String),
  timestamps: Timestamps,
  nodeSettings: Settings,
  annotationsGroup: AnnotationsGroup
}

/** The fields shared by every node. */
export const Node = Schema.Struct(nodeFields)
export type Node = typeof Node.Type
export type NodeEncoded = typeof Node.Encoded

/** A note or a list. */
export const TopLevelNode = Schema.Struct({
  ...nodeFields,
  color: optional(Schema.Enum(ColorValue)),
  isArchived: optional(Schema.Boolean),
  isPinned: optional(Schema.Boolean),
  title: nullish(Schema.String),
  labelIds: optional(LabelRefs),
  // The server sends `roleInfo`; `save` writes `collaborators`, which is only
  // read back from a restored state, and leniently.
  roleInfo: optional(Schema.Array(RoleInfo)),
  collaborators: optional(Schema.Unknown),
  shareRequests: optional(ShareRequests),
  moved: optional(Schema.Unknown)
})
export type TopLevelNode = typeof TopLevelNode.Type
export type TopLevelNodeEncoded = typeof TopLevelNode.Encoded

export const ListItem = Schema.Struct({
  ...nodeFields,
  parentServerId: nullish(Schema.String),
  superListItemId: nullish(Schema.String),
  checked: optional(Schema.Boolean)
})
export type ListItem = typeof ListItem.Type
export type ListItemEncoded = typeof ListItem.Encoded

/** A blob node. The descriptor in `blob` is decoded separately, by its type. */
export const Blob = Schema.Struct({
  ...nodeFields,
  blob: optional(Schema.Unknown)
})
export type Blob = typeof Blob.Type
export type BlobEncoded = Omit<typeof Blob.Encoded, "blob"> & { readonly blob?: AnyNodeBlobEncoded }

export type AnyNodeEncoded = NodeEncoded | TopLevelNodeEncoded | ListItemEncoded | BlobEncoded

/** Just enough of a blob descriptor to pick the schema for the rest of it. */
export const BlobHeader = Schema.Struct({
  type: optional(Schema.NullOr(Schema.Unknown))
})

/**
 * Just enough of a node to route it during a sync: a known id without a
 * `parentId` is a deletion, and the `type` picks the class to build.
 */
export const NodeHeader = Schema.Struct({
  id: Schema.String,
  parentId: optional(Schema.NullOr(Schema.String)),
  type: optional(Schema.Unknown),
  serverId: optional(Schema.Unknown),
  baseVersion: optional(Schema.Unknown)
})
export type NodeHeader = typeof NodeHeader.Type

/** The `userInfo` section of a sync response. Only the labels are modelled. */
export const UserInfo = Schema.Struct({
  labels: optional(Schema.Array(Schema.Unknown))
})
export type UserInfo = typeof UserInfo.Type

/** The response of the `changes` endpoint. */
export const Changes = Schema.Struct({
  toVersion: Schema.String,
  truncated: optional(Schema.Boolean),
  forceFullResync: optional(Schema.Boolean),
  upgradeRecommended: optional(Schema.Boolean),
  userInfo: optional(UserInfo),
  nodes: optional(Schema.Array(Schema.Unknown))
})
export type Changes = typeof Changes.Type

/** An error body, as every Google API endpoint used here returns it. */
export const ErrorBody = Schema.Struct({
  error: Schema.Struct({
    code: Schema.Number
  })
})

/** What `Keep.dump` returns and `Keep.restore` accepts. */
export const State = Schema.Struct({
  keep_version: Schema.NullOr(Schema.String),
  labels: Schema.Array(Schema.Unknown),
  nodes: Schema.Array(Schema.Unknown)
})
export type State = typeof State.Type

/** A dumped state with its contents typed, as `Keep.dump` produces it. */
export interface StateEncoded {
  readonly keep_version: string | null
  readonly labels: ReadonlyArray<LabelEncoded>
  readonly nodes: ReadonlyArray<AnyNodeEncoded>
}
