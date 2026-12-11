// Client ID Metadata Documents: an OAuth client is identified by an https URL that serves its own metadata as JSON.

const MAX_BYTES = 65536;
const TIMEOUT_MS = 5000;

type Result = { ok: true; clientName: string } | { ok: false; message: string };

const fail = (message: string): Result => ({ ok: false, message });

const parseUrl = (s: string): URL | null => {
  try {
    return new URL(s);
  } catch {
    return null;
  }
};

/** A hostname that names the machine itself: `localhost` (and `*.localhost`), 127.0.0.0/8 or `[::1]`. */
export const isLoopbackHost = (hostname: string) =>
  hostname === "localhost" || hostname.endsWith(".localhost") || /^127\.\d+\.\d+\.\d+$/.test(hostname) || hostname === "[::1]";

/** IPv4 or IPv6 literal, after URL parsing (which turns forms such as `0x7f.1` into dotted IPv4). */
const isIpLiteral = (hostname: string) => /^\d+\.\d+\.\d+\.\d+$/.test(hostname) || hostname.startsWith("[");

/**
 * Whether a CIMD `redirect_uris` entry allows the request's `redirect_uri`: exactly equal, or, for an entry on
 * `http://localhost` or `http://127.0.0.1`, equal in everything but the port (native apps such as Claude Code pick a free port).
 */
function redirectAllowed(entry: unknown, requested: string): boolean {
  if (typeof entry !== "string") return false;
  if (entry === requested) return true;
  const a = parseUrl(entry);
  const b = parseUrl(requested);
  if (!a || !b || a.protocol !== "http:" || (a.hostname !== "localhost" && a.hostname !== "127.0.0.1")) return false;
  a.port = "";
  b.port = "";
  return a.href === b.href;
}

/** Reads the body as text, giving up (null) once it passes `MAX_BYTES`. */
async function readCapped(res: Response): Promise<string | null> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BYTES) {
    await res.body?.cancel();
    return null;
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { bytes.set(c, at); at += c.byteLength; }
  return new TextDecoder().decode(bytes);
}

/**
 * Fetches and checks the client's metadata document (no caching, no redirects followed, 5 s, at most 64 KB).
 * `ok` means `clientId` is a fetchable https URL whose JSON names itself, has a `client_name`, and lists `redirectUri`.
 * Never throws: every problem is a message for the authorize page.
 */
export async function loadClientMetadata(clientId: string, redirectUri: string, fetcher: typeof fetch = fetch): Promise<Result> {
  const url = parseUrl(clientId);
  if (!url || url.protocol !== "https:" || url.pathname === "/" || url.username || url.password || url.hash) {
    return fail("The app's client_id must be an https URL with a path.");
  }
  if (isIpLiteral(url.hostname) || url.hostname === "localhost" || url.hostname.endsWith(".localhost")) {
    return fail("The app's client_id cannot be an IP address or localhost.");
  }

  let text: string | null;
  try {
    const res = await fetcher(clientId, {
      redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS), headers: { Accept: "application/json" },
    });
    if (res.status < 200 || res.status > 299) {
      await res.body?.cancel();
      return fail(`The app's metadata document could not be loaded (HTTP ${res.status}).`);
    }
    text = await readCapped(res);
  } catch {
    return fail("The app's metadata document could not be loaded.");
  }
  if (text === null) return fail("The app's metadata document is larger than 64 KB.");

  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return fail("The app's metadata document is not JSON.");
  }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) return fail("The app's metadata document is not a JSON object.");
  const meta = doc as Record<string, unknown>;
  if (meta.client_id !== clientId) return fail("The app's metadata document names a different client_id.");
  if (typeof meta.client_name !== "string" || meta.client_name.trim() === "") return fail("The app's metadata document has no client_name.");
  if (!Array.isArray(meta.redirect_uris) || !meta.redirect_uris.some((e) => redirectAllowed(e, redirectUri))) {
    return fail("The app's metadata document does not list this redirect_uri.");
  }
  return { ok: true, clientName: meta.client_name.trim() };
}
