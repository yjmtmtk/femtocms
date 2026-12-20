// Where a key may be used from: IP ranges (the CF-Connecting-IP address) and host names (the request URL's host).
// Pure: no D1, no Ctx. The server is the one place that checks a rule; callers store what parseWhere returns.
import { invalid, type Issue } from "./errors";
import { isObject } from "./ids";

export interface WhereRule { ip?: string[]; host?: string[] }
/** Where a request comes from. `ip` is canonical text, null when the header is missing or unreadable. */
export interface From { ip: string | null; host: string }

export const WHERE_MAX = 20;
/** The address every Worker on Cloudflare calls from: a range holding it would let all of them in. */
export const WORKERS_EGRESS = "2a06:98c0:3600::103";

interface Addr { v: 4 | 6; n: bigint }
/** An address with a prefix; `n` is as given (host bits are not cleared). */
interface Range extends Addr { p: number }

const BITS = { 4: 32, 6: 128 } as const;
const KINDS = ["ip", "host"] as const;
const NOT_AN_ADDRESS = "Not an IP address or range (such as 203.0.113.0/24 or 2001:db8::/32)";
const NOT_A_HOST = "Not a host name (such as admin.example.com)";

const mask = (v: 4 | 6, p: number): bigint => ((1n << BigInt(p)) - 1n) << BigInt(BITS[v] - p);
const network = (r: Range): bigint => r.n & mask(r.v, r.p);

function parseV4(text: string): bigint | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  let n = 0n;
  for (const part of parts) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part) || Number(part) > 255) return null;
    n = (n << 8n) | BigInt(part);
  }
  return n;
}

function parseV6(text: string): bigint | null {
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const groups = (side: string): bigint[] | null => {
    if (side === "") return [];
    const out: bigint[] = [];
    const parts = side.split(":");
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (part.includes(".")) {
        // an embedded IPv4 tail: the last thing in the whole address, so the last of the second half (or of the only half)
        const v4 = parseV4(part);
        if (v4 === null || i !== parts.length - 1) return null;
        out.push(v4 >> 16n, v4 & 0xffffn);
      } else if (/^[0-9a-fA-F]{1,4}$/.test(part)) out.push(BigInt("0x" + part));
      else return null;
    }
    return out;
  };
  const head = groups(halves[0]);
  const tail = halves.length === 2 ? groups(halves[1]) : [];
  if (!head || !tail) return null;
  // a tail address can only end the text: "1.2.3.4::" is not an address
  if (halves.length === 2 && halves[0].includes(".")) return null;
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const all = [...head, ...Array<bigint>(halves.length === 2 ? missing : 0).fill(0n), ...tail];
  return all.reduce((n, g) => (n << 16n) | g, 0n);
}

/** One address, no prefix and no zone. An IPv4-mapped IPv6 address (`::ffff:a.b.c.d`) is the IPv4 address. */
function parseAddr(text: string): Addr | null {
  if (!text.includes(":")) {
    const n = parseV4(text);
    return n === null ? null : { v: 4, n };
  }
  const n = parseV6(text);
  if (n === null) return null;
  return n >> 32n === 0xffffn ? { v: 4, n: n & 0xffffffffn } : { v: 6, n };
}

/** An address or `address/prefix` (no prefix = the whole address). A mapped range keeps its IPv4 meaning (prefix minus 96). */
function parseRange(text: string): Range | null {
  const slash = text.indexOf("/");
  const addrText = slash < 0 ? text : text.slice(0, slash);
  const addr = parseAddr(addrText);
  if (!addr) return null;
  // parseAddr folds a mapped address to IPv4, so its prefix counts from the IPv6 form
  const mapped = addr.v === 4 && addrText.includes(":");
  const full = mapped ? 128 : BITS[addr.v];
  let p: number = full;
  if (slash >= 0) {
    const t = text.slice(slash + 1);
    if (!/^(0|[1-9][0-9]{0,2})$/.test(t)) return null;
    p = Number(t);
    if (p > full) return null;
  }
  if (mapped) {
    if (p < 96) return null;
    p -= 96;
  }
  return { v: addr.v, n: addr.n, p };
}

function formatAddr(v: 4 | 6, n: bigint): string {
  if (v === 4) return [24n, 16n, 8n, 0n].map((s) => String((n >> s) & 0xffn)).join(".");
  const groups = Array.from({ length: 8 }, (_, i) => Number((n >> BigInt(16 * (7 - i))) & 0xffffn));
  // RFC 5952: compress the longest run of two or more zero groups, the first on a tie
  let best = -1;
  let bestLen = 1;
  for (let i = 0; i < 8; ) {
    if (groups[i] !== 0) { i++; continue; }
    let j = i;
    while (j < 8 && groups[j] === 0) j++;
    if (j - i > bestLen) { best = i; bestLen = j - i; }
    i = j;
  }
  const hex = groups.map((g) => g.toString(16));
  if (best < 0) return hex.join(":");
  return hex.slice(0, best).join(":") + "::" + hex.slice(best + bestLen).join(":");
}

/** Canonical text: a single address without a prefix, a range always with its prefix (host bits cleared). */
const formatRange = (r: Range): string => formatAddr(r.v, network(r)) + (r.p === BITS[r.v] ? "" : "/" + r.p);

const EGRESS = parseAddr(WORKERS_EGRESS)!;

const inside = (r: Range, of: Range): boolean => r.v === of.v && r.p >= of.p && (r.n & mask(of.v, of.p)) === network(of);

/** The canonical text of an ip value, or the reason it is refused. */
function checkIp(value: unknown): { text: string } | { message: string } {
  if (typeof value !== "string") return { message: NOT_AN_ADDRESS };
  const range = parseRange(value);
  if (!range) {
    const zone = value.indexOf("%");
    if (zone > 0 && parseRange(value.slice(0, zone))) return { message: "An IP range has no zone (the part after %)" };
    return { message: NOT_AN_ADDRESS };
  }
  if (range.p === 0) return { message: "/0 is every address; leave ip out to allow any address" };
  if (inside({ ...EGRESS, p: 128 }, range)) {
    return { message: `This range holds ${WORKERS_EGRESS}, the address every Worker on Cloudflare calls from, so it would let all of them in` };
  }
  const text = formatRange(range);
  if (network(range) !== range.n) {
    return { message: `${value} has bits set after the prefix; did you mean ${text}?` };
  }
  return { text };
}

/** A host name in canonical form (lower case, IDN as punycode), or null. */
function hostName(value: string): string | null {
  // ASCII is only letters, digits, "." and "-"; anything else (a scheme, port, path, "@", "*", a space) is not a host name
  if (!/^[A-Za-z0-9.\-\u0080-\uffff]+$/.test(value)) return null;
  let url: URL;
  try {
    url = new URL("http://" + value);
  } catch {
    return null;
  }
  const host = url.hostname;
  if (url.href !== `http://${host}/` || host.length > 253) return null;
  const labels = host.split(".");
  if (!labels.every((l) => l.length <= 63 && /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(l))) return null;
  // a last label of digits is an IP address to a URL, never a host name
  if (/^[0-9]+$/.test(labels[labels.length - 1])) return null;
  return host;
}

/** The host name inside a URL or "name:port/path", when it would itself be accepted. */
function suggestHost(value: string): string | null {
  const tries = [() => new URL(value)];
  if (!value.includes("://")) tries.push(() => new URL("http://" + value));
  for (const make of tries) {
    try {
      const host = hostName(make().hostname);
      if (host) return host;
    } catch { /* not a URL */ }
  }
  return null;
}

function checkHost(value: unknown): { text: string } | { message: string } {
  if (typeof value !== "string") return { message: NOT_A_HOST };
  const bare = value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value;
  if (parseAddr(bare)) return { message: "An IP address goes in ip, not host" };
  const text = hostName(value);
  if (text) return { text };
  const suggestion = suggestHost(value);
  return { message: suggestion ? `Not a host name; did you mean ${suggestion}?` : NOT_A_HOST };
}

function checkList(
  raw: unknown, kind: "ip" | "host", path: string, issues: Issue[], check: (v: unknown) => { text: string } | { message: string },
): string[] {
  const at = `${path}.${kind}`;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > WHERE_MAX) {
    issues.push({
      path: at,
      message: kind === "ip" ? "ip must be a list of 1 to 20 IP addresses or ranges" : "host must be a list of 1 to 20 host names",
    });
    return [];
  }
  const first = new Map<string, number>();
  const out: string[] = [];
  raw.forEach((value, i) => {
    const r = check(value);
    if ("message" in r) return void issues.push({ path: `${at}[${i}]`, message: r.message });
    const j = first.get(r.text);
    if (j !== undefined) return void issues.push({ path: `${at}[${i}]`, message: `Same as ${at}[${j}]` });
    first.set(r.text, i);
    out.push(r.text);
  });
  return out;
}

/**
 * Parses a where rule given as input. `null` is "anywhere" (returns null); anything mistaken is refused, never dropped:
 * one validation_failed carrying every issue. `undefined` (not given) is for the caller to decide.
 */
export function parseWhere(raw: unknown, path = "where"): WhereRule | null {
  if (raw === null) return null;
  if (!isObject(raw)) {
    throw invalid([{
      path, message: "where must be an object with ip and/or host, or null for anywhere", expected: "{ ip?: string[], host?: string[] } | null",
    }], "Invalid where");
  }
  const keys = Object.keys(raw);
  if (!keys.length) throw invalid([{ path, message: "where needs ip or host (or null for anywhere)" }], "Invalid where");
  const issues: Issue[] = keys.filter((k) => !(KINDS as readonly string[]).includes(k))
    .map((k) => ({ path: `${path}.${k}`, message: "unknown property", expected: KINDS.join(", ") }));
  const rule: WhereRule = {};
  if (keys.includes("ip")) rule.ip = checkList(raw.ip, "ip", path, issues, checkIp);
  if (keys.includes("host")) rule.host = checkList(raw.host, "host", path, issues, checkHost);
  if (issues.length) throw invalid(issues, "Invalid where");
  return rule;
}

/** Where a request comes from: the CF-Connecting-IP header read as one address, and the URL's host (no port). */
export function fromRequest(ipHeader: string | null | undefined, url: string): From {
  const addr = typeof ipHeader === "string" ? parseAddr(ipHeader) : null;
  return { ip: addr ? formatAddr(addr.v, addr.n) : null, host: new URL(url).hostname };
}

/** Whether a request from `from` may use a key with this rule: every kind the rule has must match, any value within a kind. */
export function allows(rule: WhereRule | null, from: From): boolean {
  if (!rule) return true;
  if (rule.ip) {
    const addr = from.ip === null ? null : parseAddr(from.ip);
    if (!addr) return false;
    const hit = rule.ip.some((text) => {
      const r = parseRange(text);
      return r !== null && r.v === addr.v && (addr.n & mask(r.v, r.p)) === network(r);
    });
    if (!hit) return false;
  }
  return !rule.host || rule.host.includes(from.host);
}

/** Whether `child` is no wider than `parent`: the parent's every kind is in the child, and every child value lies inside a parent value. */
export function within(child: WhereRule | null, parent: WhereRule | null): boolean {
  if (!parent) return true;
  if (!child) return false;
  if (parent.ip) {
    if (!child.ip) return false;
    const parents = parent.ip.map(parseRange);
    const ok = child.ip.every((text) => {
      const c = parseRange(text);
      return c !== null && parents.some((q) => q !== null && inside(c, q));
    });
    if (!ok) return false;
  }
  if (parent.host) {
    if (!child.host || !child.host.every((h) => parent.host!.includes(h))) return false;
  }
  return true;
}

/** The kinds a rule has, for a message that never shows the allowed values. */
export function whereKinds(rule: WhereRule): string {
  return rule.ip && rule.host ? "IP ranges and host names" : rule.ip ? "IP ranges" : "host names";
}
