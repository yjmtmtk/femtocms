// Pure module: the CLI imports this too. No Env / D1 / Ctx / cloudflare:* imports.

export type Permission = "write_drafts" | "edit_others" | "publish" | "edit_published" | "upload_media";

/** Canonical order: used for storage, display and comparison. */
export const PERMISSIONS: readonly Permission[] = ["write_drafts", "edit_others", "publish", "edit_published", "upload_media"];

export const PRESETS: { contributor: readonly Permission[]; editor: readonly Permission[] } = {
  contributor: ["write_drafts", "upload_media"],
  editor: PERMISSIONS,
};

/** Validates a permission list: known names only, non-empty. De-duplicates and returns the canonical order. */
export function normalizePermissions(
  input: unknown,
): { ok: true; permissions: Permission[] } | { ok: false; message: string } {
  if (!Array.isArray(input)) return { ok: false, message: "permissions must be an array of permission names" };
  const known = new Set<string>(PERMISSIONS);
  for (const p of input) {
    if (typeof p !== "string" || !known.has(p)) {
      return { ok: false, message: `unknown permission ${JSON.stringify(p)} (use ${PERMISSIONS.join(", ")})` };
    }
  }
  if (input.length === 0) return { ok: false, message: "permissions must not be empty" };
  const given = new Set<unknown>(input);
  return { ok: true, permissions: PERMISSIONS.filter((p) => given.has(p)) };
}

const sameSet = (a: readonly Permission[], b: readonly Permission[]) =>
  a.length === b.length && b.every((p) => a.includes(p));

/** The kind shown for a key: admin, read, a preset name when the permissions equal it exactly, else custom. */
export function keyKind(
  role: "admin" | "read" | "member",
  permissions: readonly Permission[],
): "admin" | "read" | "contributor" | "editor" | "custom" {
  if (role !== "member") return role;
  if (sameSet(permissions, PRESETS.contributor)) return "contributor";
  if (sameSet(permissions, PRESETS.editor)) return "editor";
  return "custom";
}
