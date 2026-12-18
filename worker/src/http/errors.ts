import { FemtoError, type Issue, type ItemError } from "../core/errors";

export interface ErrorBody { error: { code: string; message: string; issues?: Issue[]; hint?: string; retrySafe?: boolean; items?: ItemError[] } }

/** The API error JSON for any thrown value (shared by HTTP and MCP). Unexpected errors are logged, never leaked. */
export function errorBody(err: unknown): { status: number; body: ErrorBody } {
  if (err instanceof FemtoError) {
    const error: ErrorBody["error"] = { code: err.code, message: err.message };
    if (err.issues) error.issues = err.issues;
    if (err.hint) error.hint = err.hint;
    if (err.retrySafe !== undefined) error.retrySafe = err.retrySafe;
    if (err.items) error.items = err.items;
    return { status: err.status, body: { error } };
  }
  console.error(err);
  return { status: 500, body: { error: { code: "internal", message: "Internal error" } } };
}

/** Maps any thrown value to the API error response. */
export function errorResponse(err: unknown): Response {
  const { status, body } = errorBody(err);
  // A busy database clears in a moment: tell clients to come back soon and caches not to keep the answer. A Cloudflare
  // limit does not clear in a moment, so there is no Retry-After, but a cache must not keep that answer either.
  // A key's own write limit (rate_limited) says when its window ends.
  const retryAfter = err instanceof FemtoError ? err.retryAfter : undefined;
  const headers: Record<string, string> | undefined = status === 503
    ? { "Retry-After": "1", "Cache-Control": "no-store" }
    : status === 429
      ? retryAfter !== undefined ? { "Retry-After": String(retryAfter), "Cache-Control": "no-store" } : { "Cache-Control": "no-store" }
      : undefined;
  return Response.json(body, { status, headers });
}
