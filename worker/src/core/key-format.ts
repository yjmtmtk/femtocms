// Pure module (Web Crypto only): the CLI imports this too. No Env / D1 / Ctx / cloudflare:* imports.
import { invalid } from "./errors";
import { newId } from "./ids";
import { OWNER_ID } from "./roles";

/** How much of the plaintext key is stored (and shown) so a key can be recognised without revealing it. */
export const KEY_PREFIX_LENGTH = 16;
export const USER_NAME_MAX = 100;
export const KEY_LABEL_MAX = 64;
/** Every key: the role lives on the user and can change, so the key does not encode it. Checked before touching the DB. */
export const KEY_RE = /^fcms_[0-9a-zA-Z]{32}$/;
/** An invitation ticket: a one-time secret exchanged once for a key. It never matches KEY_RE, and never authenticates. */
export const TICKET_RE = /^fcmsi_[0-9a-zA-Z]{32}$/;
/** How long an unused ticket lasts (or until its key's own expiry, when that is sooner). */
export const INVITATION_DAYS = 7;
/** The answer to `roles` on any key creation but a child key's (the HTTP API refuses it as an unknown property; the CLI before sending). */
export const KEY_ROLES_HINT = "roles narrow only a child key (keys create --child --roles); a user's table is set with users update.";

const CHARS = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
// 248 = 62 * 4: rejecting bytes >= 248 keeps the modulo unbiased.
const LIMIT = 248;
const SECRET_LENGTH = 32;

export async function hashKey(plain: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(plain));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** 32 unbiased base62 characters: the secret part of a key and of a ticket. */
function generateSecret(): string {
  let secret = "";
  while (secret.length < SECRET_LENGTH) {
    for (const b of crypto.getRandomValues(new Uint8Array(SECRET_LENGTH * 2))) {
      if (b < LIMIT && secret.length < SECRET_LENGTH) secret += CHARS[b % 62];
    }
  }
  return secret;
}

export const generateKey = (): string => "fcms_" + generateSecret();

export const generateTicket = (): string => "fcmsi_" + generateSecret();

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
  // Commands find a user by id first, so a name shaped like an id ("u_owner") would point at someone else.
  if (/^u_/i.test(trimmed)) return { ok: false, message: 'name cannot start with "u_" (user ids start that way)' };
  // A command line would read it as an option (keys create -x).
  if (trimmed.startsWith("-")) return { ok: false, message: 'name cannot start with "-" (commands would read it as an option)' };
  return { ok: true, name: trimmed };
}

/** A key label: null when absent or empty after trimming, otherwise the trimmed text. Never used for auth or authorship. */
export function checkKeyLabel(label: unknown): { ok: true; label: string | null } | { ok: false; message: string } {
  if (typeof label !== "string") return { ok: false, message: "label must be a string" };
  const trimmed = label.trim();
  if (trimmed.length > KEY_LABEL_MAX) return { ok: false, message: `label must be at most ${KEY_LABEL_MAX} characters` };
  if (CONTROL_RE.test(trimmed)) return { ok: false, message: "label cannot contain line breaks or control characters" };
  return { ok: true, label: trimmed === "" ? null : trimmed };
}

const DATE_RE = /^(\d{4})-(\d\d)-(\d\d)$/;
const DATE_TIME_RE = /^(\d{4})-(\d\d)-(\d\d)T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/;
/** The last moment `toISOString()` writes in its 24-character form (later years get a sign and six digits). */
const MAX_AT = Date.UTC(9999, 11, 31, 23, 59, 59, 999);

/** Whether year, month (1-12) and day name a day that exists (Date.UTC would roll 2027-02-30 over to March). */
const isRealDay = (y: number, m: number, d: number): boolean => {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
};

/**
 * The expiry of a new key as stored (`Date.prototype.toISOString()` text, so text order is time order), or null for none
 * (`undefined` or null). A bare date `YYYY-MM-DD` ends that UTC day (the next day at 00:00:00.000Z); a date-time needs
 * `Z` or an offset. Anything else, or a time that is not after `now`, is `validation_failed` on `expiresAt`.
 */
export function checkedExpiry(input: unknown, now: Date): string | null {
  if (input === undefined || input === null) return null;
  const fail = (message: string) =>
    invalid(
      [{ path: "expiresAt", message, expected: "a date (2026-12-31) or a date-time with Z or an offset (2026-12-31T18:00:00+09:00)", received: input }],
      undefined,
      "A bare date ends that day in UTC. The time must be in the future.",
    );
  if (typeof input !== "string") throw fail("must be a date or a date-time string");
  let at = NaN;
  const d = DATE_RE.exec(input);
  if (d) {
    const [y, m, day] = [Number(d[1]), Number(d[2]), Number(d[3])];
    if (isRealDay(y, m, day)) at = Date.UTC(y, m - 1, day + 1);
  } else {
    const t = DATE_TIME_RE.exec(input);
    // The day must exist too: V8 would roll 2027-02-30T00:00:00Z over to March.
    if (t && isRealDay(Number(t[1]), Number(t[2]), Number(t[3]))) at = Date.parse(input);
  }
  if (Number.isNaN(at)) throw fail("is not a date or a date-time with Z or an offset");
  if (at > MAX_AT) throw fail("is after the year 9999");
  if (at <= now.getTime()) throw fail("is not in the future");
  return new Date(at).toISOString();
}

/** `<n>d` or `<n>h` (n a positive whole number) from `now` as an expiry (ISO text); null for anything else. */
export function parseDuration(text: string, now: Date): string | null {
  const m = /^(\d+)([dh])$/.exec(text);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isSafeInteger(n) || n < 1) return null;
  const at = new Date(now.getTime() + n * (m[2] === "d" ? 86_400_000 : 3_600_000));
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
}

/**
 * A user name as one shell argument in a suggested command: bare when it holds only letters, digits and `_.@%+=:,/-`
 * and does not start with `-`, else in double quotes (with `"`, backslash, `$` and backticks escaped).
 */
export function cliArg(name: string): string {
  if (/^[\p{L}\p{N}_.@%+=:,/][\p{L}\p{N}_.@%+=:,/-]*$/u.test(name)) return name;
  return `"${name.replace(/["\\$`]/g, "\\$&")}"`;
}

/** Whether `ref` has the shape of a user id (`u_owner` or `newId("u")`), so it must not be echoed as a name. */
export const looksLikeUserId = (ref: string): boolean => ref === OWNER_ID || /^u_[0-9a-z]{12}$/.test(ref);

/**
 * The hint for a user that does not exist (or was removed). It names the user so it can be copied and run: the removed
 * user's own name, the ref when it is a name, a placeholder when the ref is an id.
 */
export function noSuchUserHint(ref: string, removedName: string | null): string {
  const name = removedName !== null ? cliArg(removedName) : looksLikeUserId(ref) ? "<name>" : cliArg(ref);
  return name === "<name>" ? "Run users add <name> --roles <table> first." : `Run users add ${name} --roles ... first.`;
}

const sqlString = (s: string) => `'${s.replaceAll("'", "''")}'`;

/**
 * One line of SQL for `cf d1 raw --sql` that registers `plainKey` as a key of the owner. The plaintext key never appears in it.
 * The owner is found by id only: it is inserted (named "owner", roles {"*":"admin"}) when absent, and an existing owner keeps its name.
 * A plain INSERT, so another user already named "owner" makes it fail (UNIQUE) instead of picking another name.
 * The key is INSERT OR IGNORE: keys.hash is UNIQUE, so registering the same key again is a no-op.
 */
export async function bootstrapSql(plainKey: string, nowIso: string): Promise<string> {
  if (!KEY_RE.test(plainKey)) throw new Error("plainKey must look like fcms_ + 32 alphanumeric characters");
  if (!/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(nowIso)) throw new Error("nowIso must be an ISO 8601 UTC timestamp");
  const owner = sqlString(OWNER_ID);
  const now = sqlString(nowIso);
  return (
    `INSERT INTO users (id, name, roles, created_at) SELECT ${owner}, 'owner', '{"*":"admin"}', ${now} ` +
    `WHERE NOT EXISTS (SELECT 1 FROM users WHERE id = ${owner}); ` +
    "INSERT OR IGNORE INTO keys (id, user_id, hash, prefix, created_at) VALUES (" +
    [sqlString(newId("k")), owner, sqlString(await hashKey(plainKey)), sqlString(plainKey.slice(0, KEY_PREFIX_LENGTH)), now].join(", ") +
    ")"
  );
}
