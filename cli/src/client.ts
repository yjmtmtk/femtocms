import type { Issue, ItemError } from "../../worker/src/core/errors";

export class ApiError extends Error {
  readonly issues?: Issue[];
  readonly hint?: string;
  /** From a 503: true means the server sent no write, so the same request can be sent again. Absent when the server did not say. */
  readonly retrySafe?: boolean;
  /** A failed batch: each failing item's own error. */
  readonly items?: ItemError[];
  /** Lines for people, printed after the issues and before the hint. */
  readonly details?: string[];
  /** Merged into the `--json` error. */
  readonly extra?: Record<string, unknown>;

  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    opts?: { issues?: Issue[]; hint?: string; retrySafe?: boolean; items?: ItemError[]; details?: string[]; extra?: Record<string, unknown> },
  ) {
    super(message);
    this.name = "ApiError";
    this.issues = opts?.issues;
    this.hint = opts?.hint;
    this.retrySafe = opts?.retrySafe;
    this.items = opts?.items;
    this.details = opts?.details;
    this.extra = opts?.extra;
  }
}

/** The message of an error, with an `ApiError`'s validation issues appended as `path: message` (for a message that is printed inside another one). */
export function messageWithIssues(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e);
  const issues = e instanceof ApiError ? e.issues : undefined;
  return issues?.length ? `${message} (${issues.map((i) => `${i.path}: ${i.message}`).join("; ")})` : message;
}

/** A body that is read while it is sent (a file stream): never held in memory, and needs `duplex: "half"` and a known length. */
export type StreamBody = ReadableStream | AsyncIterable<Uint8Array>;

export interface RequestOptions {
  query?: Record<string, string | undefined>;
  json?: unknown;
  body?: BodyInit | StreamBody;
  /** The byte length of a stream body (the server cannot take a chunked body without one). Ignored for other bodies. */
  contentLength?: number;
  headers?: Record<string, string>;
  /** Send a 503 again (up to 3 times) whatever retrySafe says: for requests that are safe to repeat by design (entries batch). */
  resend503?: boolean;
  /** `false`: leave the client's message off this request (one the server refuses a message on, because it records nothing of its own). */
  message?: false;
}

const isStream = (b: unknown): b is StreamBody =>
  typeof b === "object" && b !== null && (b instanceof ReadableStream || Symbol.asyncIterator in b);

export interface ClientOptions {
  /** Waits between retries (replaced in tests). */
  sleep?: (ms: number) => Promise<void>;
  /** The first wait before a retry; each next one doubles. Default 1000. */
  retryDelayMs?: number;
  /** The why of the writes this client sends (`-m`): sent as `Femtocms-Message`, percent-encoded, on every request that is not a GET. */
  message?: string;
}

/** How many times a request that got a 503 is sent again. */
const MAX_RETRIES = 3;

const UNKNOWN_503_HINT =
  "The server is busy. A read can be sent again; an update or a publish can be sent again safely; a create may have succeeded, so look it up by slug or unique value first.";

export class FemtoClient {
  private readonly base: string;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly retryDelayMs: number;
  private readonly message: string | undefined;

  constructor(
    /** `key: null` sends no `Authorization` header (the exchange of an invitation takes none). */
    private readonly p: { url: string; key: string | null; headers?: Record<string, string> },
    private readonly fetchImpl: typeof fetch = fetch,
    opts: ClientOptions = {},
  ) {
    this.base = p.url.replace(/\/+$/, "");
    this.sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.retryDelayMs = opts.retryDelayMs ?? 1000;
    this.message = opts.message;
  }

  /** The site's base URL without a trailing slash. The key is never exposed. */
  get url(): string {
    return this.base;
  }

  /** With profile headers a redirect is not followed: fetch drops Authorization on another origin but would carry a custom header there. */
  private get stayHere(): RequestInit {
    return this.p.headers && Object.keys(this.p.headers).length > 0 ? { redirect: "manual" } : {};
  }

  /**
   * What a download that bypasses `request` (a file streamed straight to disk) sends to `url`. On this site (same origin):
   * the profile headers, and the key when the file is private. On another origin nothing: a public file gets no headers,
   * a private file is refused (the key and the headers are never sent anywhere else).
   */
  downloadInit(url: string, isPrivate: boolean): RequestInit {
    if (new URL(url).origin !== new URL(this.base).origin) {
      if (isPrivate) throw new Error(`${url} is on another site than ${this.base}`);
      return {};
    }
    const headers = { ...this.p.headers, ...(isPrivate && this.p.key !== null ? { Authorization: `Bearer ${this.p.key}` } : {}) };
    return { ...(Object.keys(headers).length > 0 ? { headers } : {}), ...this.stayHere };
  }

  async request<T = unknown>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    const url = new URL(this.base + (path.startsWith("/") ? path : `/${path}`));
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, v);
    }

    // The profile's headers first, then the request's own, then the key and message: the key is never overridden.
    const headers = new Headers(this.p.headers);
    new Headers(opts.headers).forEach((v, k) => headers.set(k, v));
    if (this.p.key !== null) headers.set("Authorization", `Bearer ${this.p.key}`);
    else headers.delete("Authorization");
    // The message is sent as typed (the server checks it, in one place); a header carries only ASCII, so it travels percent-encoded.
    if (this.message !== undefined && method !== "GET" && opts.message !== false) headers.set("Femtocms-Message", encodeURIComponent(this.message));
    let body = opts.body;
    if (opts.json !== undefined) {
      headers.set("Content-Type", "application/json");
      body = JSON.stringify(opts.json);
    }
    const streamed = isStream(body);
    if (streamed && opts.contentLength !== undefined) headers.set("Content-Length", String(opts.contentLength));

    for (let attempt = 1; ; attempt++) {
      let res: Response;
      try {
        res = await this.fetchImpl(url, { method, headers, body: body as BodyInit | undefined, ...this.stayHere, ...(streamed && { duplex: "half" }) });
      } catch (e) {
        // The message must never include the key: only the URL and the underlying reason.
        const reason = e instanceof Error ? e.message : String(e);
        throw new Error(`Could not connect to ${url.href} (${reason}). Check the URL and your network`);
      }

      if (res.status === 204) return undefined as T;
      const isJson = (res.headers.get("content-type") ?? "").includes("json");
      const text = await res.text();

      if (!res.ok) {
        const err = toApiError(res, isJson ? text : "", this.stayHere.redirect === "manual" && res.status >= 300 && res.status < 400);
        // A read is always safe to repeat; a write only when the server says it sent nothing. A stream is gone once it is read.
        const again = res.status === 503 && attempt <= MAX_RETRIES && !streamed && (method === "GET" || err.retrySafe === true || opts.resend503 === true);
        if (!again) throw err;
        await this.sleep(Math.max(this.retryDelayMs * 2 ** (attempt - 1), retryAfterMs(res)));
        continue;
      }
      if (text === "") return undefined as T;
      return (isJson ? JSON.parse(text) : text) as T;
    }
  }
}

/** The longest `Retry-After` the CLI waits, so a proxy's long value cannot hang a command. */
const MAX_RETRY_AFTER_MS = 30_000;

/** `Retry-After` in seconds as milliseconds, at most 30 seconds; 0 when it is missing or not a number of seconds. */
function retryAfterMs(res: Response): number {
  const seconds = Number(res.headers.get("retry-after"));
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds * 1000, MAX_RETRY_AFTER_MS) : 0;
}

/** What a redirect that was not followed (a profile with headers) means to the person: never names a header value. */
const REDIRECT_HINT =
  "Redirects are not followed when a profile has headers. Check that the profile's URL is the site's https:// address and that its headers (such as the Access service token) are current: run femtocms login again with --header.";

function toApiError(res: Response, jsonText: string, notFollowed = false): ApiError {
  try {
    const e = (JSON.parse(jsonText) as { error?: Record<string, unknown> }).error;
    if (e && typeof e.code === "string" && typeof e.message === "string") {
      return new ApiError(res.status, e.code, e.message, {
        issues: Array.isArray(e.issues) ? (e.issues as Issue[]) : undefined,
        hint: typeof e.hint === "string" ? e.hint : undefined,
        retrySafe: typeof e.retrySafe === "boolean" ? e.retrySafe : undefined,
        items: Array.isArray(e.items) ? (e.items as ItemError[]) : undefined,
      });
    }
  } catch {
    // not JSON: fall through
  }
  return new ApiError(res.status, `http_${res.status}`, `HTTP ${res.status} ${res.statusText}`.trim(), {
    hint: notFollowed ? REDIRECT_HINT : res.status === 503 ? UNKNOWN_503_HINT : undefined,
  });
}

/** True when `GET /api` on the client's site answers `site` equal to `workerName` (any failure is false). */
export async function isSameWorker(client: FemtoClient, workerName: string): Promise<boolean> {
  try {
    return (await client.request<{ site?: unknown }>("GET", "/api"))?.site === workerName;
  } catch {
    return false;
  }
}
