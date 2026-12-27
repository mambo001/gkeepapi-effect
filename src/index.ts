/**
 * An unofficial client for the Google Keep API, built on Effect. A port of
 * the Python library gkeepapi.
 *
 * Each module is exported as a namespace:
 *
 * ```ts
 * import { Keep, Node } from "gkeepapi-effect"
 *
 * const program = Effect.gen(function*() {
 *   const keep = yield* Keep.Keep
 *   yield* keep.sync()
 *   const note = yield* keep.createNote("Todo", "Eat breakfast")
 *   note.color = Node.ColorValue.Red
 *   yield* keep.sync()
 * })
 * ```
 */

/** The tagged errors the library fails with. */
export * as Errors from "./Errors.ts"

/** Google's Android authentication endpoint, a port of gpsoauth. */
export * as GpsOAuth from "./GpsOAuth.ts"

/** The high level client: the local node tree and its sync with the server. */
export * as Keep from "./Keep.ts"

/** The low level client of the Keep sync endpoint. */
export * as KeepApi from "./KeepApi.ts"

/** The authenticated session of one account. */
export * as KeepAuth from "./KeepAuth.ts"

/** The low level client of the media endpoint. */
export * as MediaApi from "./MediaApi.ts"

/** The node tree: notes, lists, list items, labels and their parts. */
export * as Node from "./Node.ts"

/** The low level client of the reminders endpoint. */
export * as RemindersApi from "./RemindersApi.ts"

/** Schemas of the JSON the Keep API and `Keep.dump` speak. */
export * as Wire from "./Wire.ts"
