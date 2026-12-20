import { isObject } from "../../worker/src/core/ids";

/**
 * Profile headers: extra headers the CLI sends on every request to the profile's own site (an Access service token in front
 * of the Worker). One checker for `login --header`, FEMTOCMS_HEADERS and a profile read from the config file. A message
 * names a header, never its value: the values are secrets.
 */

/** The names femtocms sets itself (lower case). */
export const RESERVED_HEADERS = ["authorization", "femtocms-message", "host", "content-type", "content-length", "transfer-encoding", "connection"];

export const MAX_HEADERS = 20;

/** Where a set of headers came from: it decides the wording of the one error that names the source. */
export type HeaderSource = { kind: "flag" } | { kind: "env" } | { kind: "profile"; name: string };

/** An RFC 9110 token. */
const TOKEN_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

const ENV_SHAPE =
  'FEMTOCMS_HEADERS must be a JSON object of header names to string values, such as {"CF-Access-Client-Id":"...","CF-Access-Client-Secret":"..."}';

/** True when `fetch` takes the pair (it refuses a character above U+00FF, and says which one). */
function fetchTakes(name: string, value: string): boolean {
  try {
    new Headers().set(name, value);
    return true;
  } catch {
    return false;
  }
}

function checkEntries(entries: [string, string][], source: HeaderSource): Record<string, string> {
  const at = (message: string) => new Error(source.kind === "profile" ? `The profile "${source.name}": ${message}` : message);
  if (entries.length > MAX_HEADERS) throw at(`A profile takes at most ${MAX_HEADERS} headers`);
  const out: Record<string, string> = {};
  const seen = new Set<string>();
  for (const [name, value] of entries) {
    if (!TOKEN_RE.test(name)) {
      // A name with a space or "=" is most likely "Name=value" or "Name value" with a mistyped separator: it may hold a secret.
      throw at(/[\s=]/.test(name)
        ? 'A header name is not a valid HTTP header name (it holds a space or "="); write "Name: value"'
        : `The header name "${name}" is not a valid HTTP header name`);
    }
    if (RESERVED_HEADERS.includes(name.toLowerCase())) {
      throw at(`femtocms sets ${name} itself, so it cannot be a profile header${name.toLowerCase() === "authorization" ? " (the key goes in --key)" : ""}`);
    }
    if (value === "" || value.trim() === "" || CONTROL_RE.test(value) || !fetchTakes(name, value)) {
      throw at(`The value of the header ${name} is empty or has a line break or control character`);
    }
    if (seen.has(name.toLowerCase())) throw at(`The header ${name} is given twice`);
    seen.add(name.toLowerCase());
    out[name] = value;
  }
  return out;
}

/**
 * Checks a set of headers read from FEMTOCMS_HEADERS or a profile: an object of header names to string values. Returns it
 * as it is (the names as given); throws an Error that never holds a value.
 */
export function checkHeaders(record: unknown, source: HeaderSource): Record<string, string> {
  if (!isObject(record) || Array.isArray(record) || Object.values(record).some((v) => typeof v !== "string")) {
    throw new Error(
      source.kind === "profile" ? `The profile "${source.name}": headers must be a JSON object of header names to string values` : ENV_SHAPE,
    );
  }
  return checkEntries(Object.entries(record) as [string, string][], source);
}

/** The `--header "Name: value"` flags: each split at the first colon, name and value trimmed, then checked. */
export function parseHeaderFlag(values: string[]): Record<string, string> {
  const entries = values.map((v): [string, string] => {
    const i = v.indexOf(":");
    if (i < 0) throw new Error('--header must be "Name: value" (no ":" found)');
    return [v.slice(0, i).trim(), v.slice(i + 1).trim()];
  });
  return checkEntries(entries, { kind: "flag" });
}

/** FEMTOCMS_HEADERS (a JSON object text) as a checked set; the text is never echoed. */
export function parseHeadersEnv(text: string): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(ENV_SHAPE);
  }
  return checkHeaders(parsed, { kind: "env" });
}
