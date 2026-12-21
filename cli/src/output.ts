import { isObject } from "../../worker/src/core/ids";
import { ApiError } from "./client";

let exit: (code: number) => never = (code) => process.exit(code);

/** Tests replace the exit so printError can be observed without ending the process. */
export function setExit(fn: (code: number) => never): void {
  exit = fn;
}

export function print(result: unknown, opts: { json: boolean; human?: (r: unknown) => string }): void {
  const text = !opts.json && opts.human ? opts.human(result) : JSON.stringify(result, null, 2);
  process.stdout.write(text + "\n");
  if (!opts.json) {
    const warnings = isRecord(result) && Array.isArray(result.warnings) ? result.warnings : [];
    for (const w of warnings) if (typeof w === "string") process.stderr.write(`Warning: ${w}\n`);
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** What the CLI says for `401 Invalid API key`, in place of the server's hint (which is about the Authorization header). */
const INVALID_KEY_HINT =
  "Check that you copied the whole key (fcms_ and 32 letters and digits). A revoked key cannot be used: ask whoever gave it to you for a new invitation.";

export function printError(err: unknown, opts: { json: boolean }): never {
  const message = err instanceof Error ? err.message : String(err);
  const api = err instanceof ApiError ? err : undefined;
  const hint = api?.status === 401 && api.message === "Invalid API key" ? INVALID_KEY_HINT : api?.hint;

  if (opts.json) {
    const error: Record<string, unknown> = { code: api?.code ?? "cli_error", message };
    if (api?.issues) error.issues = api.issues;
    if (hint) error.hint = hint;
    if (api?.items) error.items = api.items;
    Object.assign(error, api?.extra ?? {});
    process.stderr.write(JSON.stringify({ error }, null, 2) + "\n");
  } else {
    const lines = [`Error: ${message}`];
    for (const i of api?.issues ?? []) {
      lines.push(`  ${i.path}: ${i.message}${i.expected ? ` (expected: ${i.expected})` : ""}`);
    }
    lines.push(...(api?.details ?? []));
    if (hint) lines.push(`Hint: ${hint}`);
    process.stderr.write(lines.join("\n") + "\n");
  }
  return exit(api ? 1 : 2);
}

/** Left-aligned plain-text table; the last column is not padded. */
export function table(rows: string[][]): string {
  if (rows.length === 0) return "";
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
  return rows
    .map((r) => r.map((cell, i) => (i === r.length - 1 ? cell : cell.padEnd(widths[i]!))).join("  ").trimEnd())
    .join("\n");
}

// --- list output ---------------------------------------------------------------------------------

export type Obj = Record<string, unknown>;

/** A value of an answer as table text: a string as it is, null or undefined as "", anything else through String. */
export const str = (v: unknown) => (typeof v === "string" ? v : v === null || v === undefined ? "" : String(v));

/** The `items` of a list answer, or none. */
export const items = (r: unknown): Obj[] => (isObject(r) && Array.isArray(r.items) ? (r.items as Obj[]) : []);

/** A table under `header`, or `(none)` when there are no rows. */
export function humanList(header: string[], rows: string[][]): string {
  return rows.length === 0 ? "(none)" : table([header, ...rows]);
}

/** The `More: --offset` line under a list, when the answer says there is more. */
export const moreLine = (r: unknown): string =>
  isObject(r) && r.hasMore === true && typeof r.nextOffset === "number" ? `\nMore: --offset ${r.nextOffset}` : "";

/** The `Total:` line under a list, when the answer has `total` (the CLI asks for it). */
export const totalLine = (r: unknown): string => (isObject(r) && typeof r.total === "number" ? `\nTotal: ${r.total}` : "");

// Escape sequences (CSI, 8-bit CSI, OSC/DCS/... strings, two-byte ESC), then any C0, DEL or C1 character left.
const ESCAPES_RE = /\u001b\[[0-?]*[ -/]*[@-~]|\u009b[0-?]*[ -/]*[@-~]|[\u001b][\]PX^_][\s\S]*?(?:\u0007|\u001b\\|$)|[\u0090\u0098\u009d\u009e\u009f][\s\S]*?(?:\u0007|\u009c|\u001b\\|$)|\u001b[\s\S]?/g;
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/g;

/** Text from the server, safe to print to a terminal. */
export const clean = (s: string) => s.replace(ESCAPES_RE, "").replace(CONTROL_RE, "");
