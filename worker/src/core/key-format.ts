// Pure module (Web Crypto only): the CLI imports this too. No Env / D1 / Ctx / cloudflare:* imports.
import { newId } from "./ids";
import { OWNER_ID } from "./roles";

/** How much of the plaintext key is stored (and shown) so a key can be recognised without revealing it. */
export const KEY_PREFIX_LENGTH = 16;
export const USER_NAME_MAX = 100;
/** Every key: the role lives on the user and can change, so the key does not encode it. Checked before touching the DB. */
export const KEY_RE = /^fcms_[0-9a-zA-Z]{32}$/;

const CHARS = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
// 248 = 62 * 4: rejecting bytes >= 248 keeps the modulo unbiased.
const LIMIT = 248;
const SECRET_LENGTH = 32;

export async function hashKey(plain: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(plain));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function generateKey(): string {
  let secret = "";
  while (secret.length < SECRET_LENGTH) {
    for (const b of crypto.getRandomValues(new Uint8Array(SECRET_LENGTH * 2))) {
      if (b < LIMIT && secret.length < SECRET_LENGTH) secret += CHARS[b % 62];
    }
  }
  return "fcms_" + secret;
}

// C0/C1 controls (incl. newline, tab, NUL) and the Unicode line/paragraph separators.
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/** Returns the trimmed name, or a human-readable problem. Uniqueness (in any case) is the database's job. */
export function checkUserName(name: unknown): { ok: true; name: string } | { ok: false; message: string } {
  if (typeof name !== "string") return { ok: false, message: "name must be a string" };
  const trimmed = name.trim();
  if (trimmed.length < 1 || trimmed.length > USER_NAME_MAX) {
    return { ok: false, message: `name must be 1 to ${USER_NAME_MAX} characters` };
  }
  if (CONTROL_RE.test(trimmed)) return { ok: false, message: "name cannot contain line breaks or control characters" };
  return { ok: true, name: trimmed };
}

const sqlString = (s: string) => `'${s.replaceAll("'", "''")}'`;

/**
 * One line of SQL for `cf d1 raw --sql` that registers `plainKey` as a key of the owner. The plaintext key never appears in it.
 * The owner is found by id only: it is inserted (named "owner", role admin) when absent, and an existing owner keeps its name.
 * A plain INSERT, so another user already named "owner" makes it fail (UNIQUE) instead of picking another name.
 * The key is INSERT OR IGNORE: keys.hash is UNIQUE, so registering the same key again is a no-op.
 */
export async function bootstrapSql(plainKey: string, nowIso: string): Promise<string> {
  if (!KEY_RE.test(plainKey)) throw new Error("plainKey must look like fcms_ + 32 alphanumeric characters");
  if (!/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(nowIso)) throw new Error("nowIso must be an ISO 8601 UTC timestamp");
  const owner = sqlString(OWNER_ID);
  const now = sqlString(nowIso);
  return (
    `INSERT INTO users (id, name, role, created_at) SELECT ${owner}, 'owner', 'admin', ${now} ` +
    `WHERE NOT EXISTS (SELECT 1 FROM users WHERE id = ${owner}); ` +
    "INSERT OR IGNORE INTO keys (id, user_id, hash, prefix, created_at) VALUES (" +
    [sqlString(newId("k")), owner, sqlString(await hashKey(plainKey)), sqlString(plainKey.slice(0, KEY_PREFIX_LENGTH)), now].join(", ") +
    ")"
  );
}
