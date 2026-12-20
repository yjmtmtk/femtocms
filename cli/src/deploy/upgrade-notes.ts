import data from "../../assets/upgrade-notes.json";

/** One `### Action needed` bullet of the CHANGELOG, word for word (cli/assets/upgrade-notes.json; the CHANGELOG is the source). */
export interface UpgradeNote {
  version: string;
  text: string;
  /** Sites that use `femtocms/render` must upgrade it to this version or later. */
  render: boolean;
  /** Sites served by `femtocms php` must generate their files again with this version. */
  php: boolean;
}

/** The first release with notes; older releases list what to change only in the CHANGELOG. */
export const NOTES_FROM: string = data.from;
export const NOTES: UpgradeNote[] = data.notes;

const CHANGELOG_URL = "https://github.com/yjmtmtk/femtocms/blob/main/CHANGELOG.md";

/** `x.y.z` as three numbers, or null. */
function parseVersion(v: string | null): [number, number, number] | null {
  const m = v === null ? null : /^(\d+)\.(\d+)\.(\d+)$/.exec(v);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
function compare(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return 0;
}

/** Below 0 when `a` is the older `x.y.z`, 0 when they are the same, above 0 when it is newer; null when either is not `x.y.z`. */
export function compareVersions(a: string, b: string): number | null {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  return pa && pb ? compare(pa, pb) : null;
}

/**
 * The notes of the releases after `from` up to `to`. An unreadable `from` gives every note up to `to` (`unknownFrom`): a note
 * too many costs less than one missed. `olderThanNotes`: `from` is older than the first release with notes.
 */
export function notesBetween(
  from: string | null, to: string, notes: UpgradeNote[] = NOTES,
): { notes: UpgradeNote[]; unknownFrom: boolean; olderThanNotes: boolean } {
  const f = parseVersion(from);
  const t = parseVersion(to);
  const upTo = (n: UpgradeNote) => {
    const v = parseVersion(n.version);
    return v !== null && (t === null || compare(v, t) <= 0);
  };
  if (f === null) return { notes: notes.filter(upTo), unknownFrom: true, olderThanNotes: false };
  if (t !== null && compare(f, t) >= 0) return { notes: [], unknownFrom: false, olderThanNotes: false };
  const after = (n: UpgradeNote) => {
    const v = parseVersion(n.version);
    return v !== null && compare(v, f) > 0;
  };
  return { notes: notes.filter((n) => after(n) && upTo(n)), unknownFrom: false, olderThanNotes: compare(f, parseVersion(NOTES_FROM)!) < 0 };
}

/** The lines `upgrade` (and `deploy` of an existing production) print after `Updated:`; none when there is nothing to say. */
export function actionNeededLines(from: string | null, to: string, notes: UpgradeNote[] = NOTES): string[] {
  const found = notesBetween(from, to, notes);
  if (found.notes.length === 0 && !found.olderThanNotes) return [];
  const lines = [
    found.unknownFrom
      ? `Could not read the version production ran before this upgrade; these notes cover every release from ${NOTES_FROM}:`
      : `Action needed (production ran ${from}, now ${to}):`,
    ...found.notes.map((n) => `  ${n.version}  ${n.text}${n.render ? " [femtocms/render]" : ""}`),
  ];
  if (found.notes.some((n) => n.render)) {
    lines.push(`A site that uses femtocms/render (your own Worker or Astro project) must be upgraded too: npm install femtocms@${to} there, then deploy it.`);
  }
  if (found.notes.some((n) => n.php)) {
    lines.push("A site served by femtocms php (PHP hosting) must be generated again: run femtocms php --out <dir> with this version, merge .htaccess.femtocms into your .htaccess, and upload femtocms.php and .htaccess.");
  }
  if (found.olderThanNotes) lines.push(`Releases before ${NOTES_FROM} list what to change only in the CHANGELOG: ${CHANGELOG_URL}`);
  return lines;
}

/** The version production runs (`GET <url>/api`, no key; the profile's headers when it has them), or null. Never throws. */
export async function productionVersion(url: string, fetchImpl: typeof fetch, headers?: Record<string, string>): Promise<string | null> {
  try {
    // With headers a redirect is not followed, so they cannot reach another origin.
    const res = await fetchImpl(`${url.replace(/\/+$/, "")}/api`, { signal: AbortSignal.timeout(10_000), ...(headers ? { headers, redirect: "manual" as const } : {}) });
    if (!res.ok) return null;
    const body = (await res.json()) as { version?: unknown };
    return typeof body?.version === "string" && parseVersion(body.version) ? body.version : null;
  } catch {
    return null;
  }
}
