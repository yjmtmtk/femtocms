export type ErrorCode =
  | "unauthorized" | "forbidden" | "not_found" | "validation_failed"
  | "conflict" | "bad_request" | "payload_too_large" | "unavailable" | "limit_exceeded"
  | "key_expired" | "key_where" | "rate_limited";

export interface Issue {
  path: string;
  message: string;
  expected?: string;
  received?: unknown;
}

/** One failing item of a batch: exactly the error the single write would give, with the item's place (0-based) in the request. */
export interface ItemError { index: number; code: ErrorCode; message: string; issues?: Issue[]; hint?: string }

const STATUS: Record<ErrorCode, number> = {
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  validation_failed: 422,
  conflict: 409,
  bad_request: 400,
  payload_too_large: 413,
  unavailable: 503,
  limit_exceeded: 429,
  key_expired: 401,
  key_where: 403,
  rate_limited: 429,
};

export class FemtoError extends Error {
  readonly status: number;
  readonly issues?: Issue[];
  readonly hint?: string;
  /** Set on `unavailable`: true when nothing was changed, so the same request can be sent again. */
  readonly retrySafe?: boolean;
  /** Set on a failed batch: each failing item's own error. */
  readonly items?: ItemError[];
  /** Set on `rate_limited`: the seconds until the key may write again (sent as Retry-After). */
  readonly retryAfter?: number;

  constructor(
    readonly code: ErrorCode,
    message: string,
    opts?: { issues?: Issue[]; hint?: string; retrySafe?: boolean; items?: ItemError[]; retryAfter?: number },
  ) {
    super(message);
    this.name = "FemtoError";
    this.status = STATUS[code];
    this.issues = opts?.issues;
    this.hint = opts?.hint;
    this.retrySafe = opts?.retrySafe;
    this.items = opts?.items;
    this.retryAfter = opts?.retryAfter;
  }
}

export const invalid = (issues: Issue[], message = "Invalid input", hint?: string) =>
  new FemtoError("validation_failed", message, { issues, hint });

/** A body flag that is absent or a boolean; anything else is `validation_failed` on `path`. */
export function assertOptionalBoolean(value: unknown, path: string): asserts value is boolean | undefined {
  if (value !== undefined && typeof value !== "boolean") {
    throw invalid([{ path, message: `${path} must be true or false`, expected: "boolean", received: value }]);
  }
}

/** One issue per property of `body` that is not in `accepted`: "unknown property", naming the accepted ones. */
export const unknownKeyIssues = (body: Record<string, unknown>, accepted: readonly string[]): Issue[] =>
  Object.keys(body).filter((k) => !accepted.includes(k)).map((k) => ({ path: k, message: "unknown property", expected: accepted.join(", ") }));

/** Refuses a body with properties it does not take: 422 validation_failed naming each one and the accepted ones. */
export function assertKnownKeys(body: Record<string, unknown>, accepted: readonly string[], hint?: string): void {
  const issues = unknownKeyIssues(body, accepted);
  if (issues.length) throw invalid(issues, undefined, hint);
}

/** The answer to a caller without a key where one is needed (`unauthorized`). */
export const authRequired = (): FemtoError =>
  new FemtoError("unauthorized", "Authentication required", { hint: "Send the header Authorization: Bearer <API key>." });

export const entryNotFound = (collection: string, idOrSlug: string) =>
  new FemtoError("not_found", `Entry "${idOrSlug}" not found in collection "${collection}"`, {
    hint: "See the existing entries with entries list <collection>, or list_entries over MCP.",
  });

export const collectionNotFound = (name: string) =>
  new FemtoError("not_found", `Collection "${name}" not found`, { hint: "See the existing collections with collections list, or list_collections over MCP." });

/** The database is busy. `retrySafe` says whether the request changed nothing, so sending it again is safe. */
export const unavailable = (retrySafe: boolean) =>
  new FemtoError("unavailable", "The database is busy (Cloudflare D1 is overloaded)", {
    retrySafe,
    hint: retrySafe
      ? "Nothing was changed. Send the same request again in a second."
      : "The change may already be saved. Read the item first: an update or a publish can be sent again safely; a create may have succeeded, so look it up by slug or unique value before creating it again.",
  });
