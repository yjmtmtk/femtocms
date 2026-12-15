export type ErrorCode =
  | "unauthorized" | "forbidden" | "not_found" | "validation_failed"
  | "conflict" | "confirmation_required" | "bad_request" | "payload_too_large" | "unavailable" | "limit_exceeded";

export interface Issue {
  path: string;
  message: string;
  expected?: string;
  received?: unknown;
}

const STATUS: Record<ErrorCode, number> = {
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  validation_failed: 422,
  conflict: 409,
  confirmation_required: 400,
  bad_request: 400,
  payload_too_large: 413,
  unavailable: 503,
  limit_exceeded: 429,
};

export class FemtoError extends Error {
  readonly status: number;
  readonly issues?: Issue[];
  readonly hint?: string;
  /** Set on `unavailable`: true when nothing was changed, so the same request can be sent again. */
  readonly retrySafe?: boolean;

  constructor(
    readonly code: ErrorCode,
    message: string,
    opts?: { issues?: Issue[]; hint?: string; retrySafe?: boolean },
  ) {
    super(message);
    this.name = "FemtoError";
    this.status = STATUS[code];
    this.issues = opts?.issues;
    this.hint = opts?.hint;
    this.retrySafe = opts?.retrySafe;
  }
}

export const invalid = (issues: Issue[], message = "Invalid input", hint?: string) =>
  new FemtoError("validation_failed", message, { issues, hint });

export const entryNotFound = (collection: string, idOrSlug: string) =>
  new FemtoError("not_found", `Entry "${idOrSlug}" not found in collection "${collection}"`, {
    hint: "Call list_entries to see the existing entries.",
  });

export const collectionNotFound = (name: string) =>
  new FemtoError("not_found", `Collection "${name}" not found`, { hint: "Call list_collections to see the existing collections." });

/** The database is busy. `retrySafe` says whether the request changed nothing, so sending it again is safe. */
export const unavailable = (retrySafe: boolean) =>
  new FemtoError("unavailable", "The database is busy (Cloudflare D1 is overloaded)", {
    retrySafe,
    hint: retrySafe
      ? "Nothing was changed. Send the same request again in a second."
      : "The change may already be saved. Read the item first: an update or a publish can be sent again safely; a create may have succeeded, so look it up by slug or unique value before creating it again.",
  });
