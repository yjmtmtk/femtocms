import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createCollection } from "../src/core/collections";
import { createCtx } from "../src/core/context";
import { assertStaff } from "../src/core/access";
import type { FemtoError } from "../src/core/errors";
import { keyExpired } from "../src/core/key-auth";
import { userCtx } from "./fixtures/users";
import { createEntry, restoreRevision } from "../src/core/entries";
import { getMediaRecord, mediaNotFound, uploadMedia } from "../src/core/media";
import { resolveUploadField } from "../src/core/media-forms";
import { createMediaLink } from "../src/core/media-links";
import { deleteMediaForGood, trashMediaMany } from "../src/core/media-delete";
import { getRevision } from "../src/core/revisions";
import { restoreFromTrash, trashEntry } from "../src/core/trash";
import { fixtures } from "./fixtures/images";

// A hint reaches the CLI, the HTTP API and MCP alike: it names the CLI command first, then the MCP tool.
const admin = () => createCtx(env, "https://cms.test", "admin");
const hintOf = async (p: Promise<unknown>) => ((await p.catch((e: unknown) => e)) as { hint?: string }).hint;

const MEDIA_HINT_FILE =
  "A file private to a collection you cannot read, or one you may not open there, answers the same: ask someone who can open it for a link (femtocms media url <id>, get_media_url over MCP).";
const MEDIA_HINT_STAFF = `See the media you may open with media list, or list_media over MCP. ${MEDIA_HINT_FILE}`;
const STAFF_HINT =
  "A reader can only read published entries. Ask a contributor or editor there to do this, or whoever manages you (a manager or admin, or the delegate who invited you) to change your roles.";

describe("hints name the right actor and step (0.37.0)", () => {
  it("an expired key says who gives a new invitation", () => {
    expect(keyExpired().hint).toBe(
      "Ask whoever invited you or gave you this key for a new invitation: the delegate who invited you, a manager or an admin.",
    );
  });

  it("a reader refused a staff operation is sent to a contributor or editor, or to whoever manages them", () => {
    const refused = (() => { try { assertStaff(userCtx("reader", "u_site", "site")); } catch (e) { return e as FemtoError; } })()!;
    expect(refused).toMatchObject({ code: "forbidden", hint: STAFF_HINT });
  });

  it("a missing or unopenable file: staff get the full hint, a caller without the media list loses its first sentence", async () => {
    expect(await hintOf(getMediaRecord(userCtx("editor", "u_ed", "ed"), "m_nope"))).toBe(MEDIA_HINT_STAFF);
    expect(mediaNotFound(admin(), "m_nope").hint).toBe(MEDIA_HINT_STAFF);
    expect(mediaNotFound(userCtx("reader", "u_site", "site"), "m_nope")).toMatchObject({
      code: "not_found", message: 'Media "m_nope" not found', hint: MEDIA_HINT_FILE,
    });
  });
});

describe("hints name the CLI command first, then the MCP tool", () => {
  it("a missing trash item, media, revision, and the media lists", async () => {
    expect(await hintOf(restoreFromTrash(admin(), "e_nope"))).toBe("See what is in the trash with trash list, or list_trash over MCP.");
    expect(await hintOf(getMediaRecord(admin(), "m_nope"))).toBe(MEDIA_HINT_STAFF);
    expect(await hintOf(trashMediaMany(admin(), ["m_nope"]))).toBe("See the existing media with media list, or list_media over MCP; nothing was moved.");
    expect(await hintOf(deleteMediaForGood(admin(), ["m_nope"]))).toBe(
      "See the media with media list or trash list, or list_media or list_trash over MCP; nothing was deleted.",
    );
  });

  it("a missing revision, the revision of an entry in the trash, a public file's link, an unknown form field", async () => {
    await createCollection(admin(), { name: "news", fields: [{ name: "title", type: "text" }] });
    const e = await createEntry(admin(), "news", { data: { title: "a" } });
    expect(await hintOf(getRevision(admin(), "news", e.id, "r_nope"))).toBe(
      "See the entry's revisions with entries revisions <collection> <id>, or list_revisions over MCP.",
    );
    await trashEntry(admin(), "news", e.id);
    expect(await hintOf(restoreRevision(admin(), "news", e.id, "r_nope"))).toBe(
      "Restore the entry from the trash first (trash restore <id>, or restore_from_trash over MCP), then restore the revision.",
    );

    const m = await uploadMedia(admin(), { bytes: fixtures.png, filename: "a.png" });
    expect(await hintOf(createMediaLink(admin(), m.id))).toBe(
      "Use its url as it is (see media list, or list_media over MCP); links that end are for private files.",
    );
    expect(await hintOf(resolveUploadField(admin(), "news.nope"))).toBe(
      "See its fields with collections get news, or get_collection over MCP. `for` names a top-level field.",
    );
  });
});
