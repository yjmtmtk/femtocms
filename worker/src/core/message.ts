import { FemtoError } from "./errors";

/** The longest message, in characters (`.length`) after trimming. */
export const MESSAGE_MAX = 500;

/** C0 and C1 controls, DEL, and the line and paragraph separators. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/**
 * The caller's reason for a write ("message"): trimmed, one line, 1 to MESSAGE_MAX characters. Returns the trimmed text or
 * throws `bad_request`; it never cuts. The one place the rules live: the HTTP header, the MCP argument and the core share it.
 */
export function checkMessage(value: string): string {
  const text = value.trim();
  if (text === "") {
    throw new FemtoError("bad_request", "message is empty", { hint: `Say why in one line (up to ${MESSAGE_MAX} characters), or leave message out.` });
  }
  if (text.length > MESSAGE_MAX) {
    throw new FemtoError("bad_request", `message is too long (${text.length} characters; at most ${MESSAGE_MAX})`, {
      hint: `Say why in one line of up to ${MESSAGE_MAX} characters; a longer account belongs in an entry.`,
    });
  }
  if (CONTROL.test(text)) {
    throw new FemtoError("bad_request", "message must be one line without control characters", {
      hint: "Put the reason on one line; a longer account belongs in an entry.",
    });
  }
  return text;
}
