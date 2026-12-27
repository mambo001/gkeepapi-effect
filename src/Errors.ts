/**
 * The errors this library fails with. Each one is a tagged error, so it can be
 * handled with `Effect.catchTag`.
 */
import { Schema } from "effect"

/** The API server returned an error. */
export class ApiError extends Schema.TaggedError<ApiError>()("ApiError", {
  /** The error code the server reported, usually the HTTP status. */
  code: Schema.Number,
  /** The `error` object of the response, as the server sent it. */
  error: Schema.Unknown
}) {
  override get message(): string {
    return `The API server returned an error (code ${this.code})`
  }
}

/** Authenticating with Google failed, or the session is not authenticated. */
export class LoginError extends Schema.TaggedError<LoginError>()("LoginError", {
  /** The error Google reported, for example `BadAuthentication`. */
  message: Schema.String,
  detail: Schema.optionalKey(Schema.String)
}) {}

/** Google wants the login finished in a browser, at `url`. */
export class BrowserLoginRequiredError
  extends Schema.TaggedError<BrowserLoginRequiredError>()("BrowserLoginRequiredError", {
    url: Schema.optionalKey(Schema.String)
  })
{
  override get message(): string {
    return "Browser login required"
  }
}

/** A label could not be created. */
export class LabelError extends Schema.TaggedError<LabelError>()("LabelError", {
  message: Schema.String
}) {}

/** The server asked for a full resync. Recover with `keep.sync({ resync: true })`. */
export class ResyncRequiredError extends Schema.TaggedError<ResyncRequiredError>()("ResyncRequiredError", {}) {
  override get message(): string {
    return "Full resync required"
  }
}

/** The server considers this client version too old to sync with. */
export class UpgradeRecommendedError
  extends Schema.TaggedError<UpgradeRecommendedError>()("UpgradeRecommendedError", {})
{
  override get message(): string {
    return "Upgrade recommended"
  }
}

/** The server reported a merge conflict on a node. */
export class MergeError extends Schema.TaggedError<MergeError>()("MergeError", {
  /** The node as the server sent it. */
  raw: Schema.Unknown
}) {
  override get message(): string {
    return "The server reported a merge conflict"
  }
}

/** An operation broke a constraint of the node tree. */
export class InvalidError extends Schema.TaggedError<InvalidError>()("InvalidError", {
  message: Schema.String
}) {}

/** Data from the server or from a saved state did not have the expected shape. */
export class ParseError extends Schema.TaggedError<ParseError>()("ParseError", {
  message: Schema.String,
  /** The data that could not be parsed. */
  raw: Schema.Unknown
}) {}

/** The errors authenticating can fail with. */
export type AuthError = LoginError | BrowserLoginRequiredError

/** The errors that mean the local state and the server have diverged. */
export type SyncError = ResyncRequiredError | UpgradeRecommendedError
