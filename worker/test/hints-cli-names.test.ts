import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createCollection } from "../src/core/collections";
import { createCtx } from "../src/core/context";
import { createEntry, restoreRevision } from "../src/core/entries";
import { getMediaRecord, uploadMedia } from "../src/core/media";
import { resolveUploadField } from "../src/core/media-forms";
import { createMediaLink } from "../src/core/media-links";
import { deleteMediaForGood, trashMediaMany } from "../src/core/media-delete";
import { getRevision } from "../src/core/revisions";
import { restoreFromTrash, trashEntry } from "../src/core/trash";
import { fixtures } from "./fixtures/images";

// A hint reaches the CLI, the HTTP API and MCP alike: it names the CLI command first, then the MCP tool.
const admin = () => createCtx(env, "https://cms.test", "admin");
const hintOf = async (p: Promise<unknown>) => ((await p.catch((e: unknown) => e)) as { hint?: string }).hint;

describe("hints name the CLI command first, then the MCP tool", () => {
  it("a missing trash item, media, revision, and the media lists", async () => {
    expect(await hintOf(restoreFromTrash(admin(), "e_nope"))).toBe("See what is in the trash with trash list, or list_trash over MCP.");
    expect(await hintOf(getMediaRecord(admin(), "m_nope"))).toBe("See the existing media with media list, or list_media over MCP.");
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
