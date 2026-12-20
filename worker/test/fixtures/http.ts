import { SELF, env } from "cloudflare:test";
import { bootstrapSql } from "../../src/core/key-format";

/** The owner's key (u_owner, name "owner", admin) that withOwner() bootstraps. */
export const OWNER_KEY = "fcms_" + "a".repeat(32);

/** Bootstraps the site with OWNER_KEY, created at `at`. */
export async function withOwner(at = "2026-11-26T00:00:00.000Z", key = OWNER_KEY): Promise<void> {
  await env.DB.exec(await bootstrapSql(key, at));
}

export interface ApiOpts { key?: string | null; body?: unknown; headers?: Record<string, string> }

/**
 * A request to the test Worker: Bearer `key` when given, a JSON body when given (a string is sent as it is, still as
 * application/json, for malformed-body tests), then `headers`.
 */
export const api = (method: string, path: string, { key, body, headers }: ApiOpts = {}): Promise<Response> =>
  SELF.fetch(`https://cms.test${path}`, {
    method,
    headers: {
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });

/** The JSON body of a response, untyped (tests read into it freely). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const json = async (res: Response): Promise<any> => res.json();
