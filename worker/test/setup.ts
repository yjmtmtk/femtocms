import { applyD1Migrations, env } from "cloudflare:test";
import { beforeEach } from "vitest";
import type { D1Migration } from "cloudflare:test";
import { INDEX_STATE_SQL } from "../src/core/indexes";
import type { Env as WorkerEnv } from "../src/env";

// Make `env` from "cloudflare:test" carry our bindings plus the migrations injected by vitest config.
declare global {
  namespace Cloudflare {
    interface Env extends WorkerEnv {
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  // Storage is not isolated per test, so start every test from empty tables (entries before collections, keys before users: FK; key_counts has no FK).
  await env.DB.batch(
    ["activity", "entry_former_slugs", "entry_revisions", "entries", "media_versions", "media_uploads", "media", "oauth_codes", "key_counts", "keys", "users", "settings", "collections"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
  );
  // Nor the indexes the collections asked for: one test's indexes must not change the next test's plans.
  const { results } = await env.DB.prepare(INDEX_STATE_SQL).all<{ k: string; v: string }>();
  const drops = results.filter((r) => r.k === "i").map((r) => env.DB.prepare(`DROP INDEX IF EXISTS ${r.v}`));
  if (drops.length > 0) await env.DB.batch(drops);
  // R2 is not isolated either: delete every object.
  let cursor: string | undefined;
  do {
    const page = await env.MEDIA.list({ cursor });
    if (page.objects.length) await env.MEDIA.delete(page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
});
