import { type Context, Hono } from "hono";
import { cors } from "hono/cors";
import { createCtx } from "./core/context";
import { FemtoError } from "./core/errors";
import { serveMedia } from "./http/media-serve";
import { loadPreview } from "./core/preview";
import type { Env } from "./env";
import { authMiddleware, keyCaller, waitUntilOf } from "./http/auth";
import { errorResponse } from "./http/errors";
import { etagMatches, PUBLIC_CACHE_CONTROL, weakEtag } from "./http/cache";
import { renderFeed } from "./core/feed";
import { renderSitemap } from "./core/sitemap";
import { runWebhook } from "./core/webhook";
import { mcpApp } from "./mcp/server";
import { oauthApp } from "./oauth/routes";
import { api } from "./http/routes";
import EMBED from "./public/embed.client.js";
import { renderPreviewPage } from "./public/preview-page";
import { isKeptPath } from "./site/paths";
import { serveSite } from "./site/serve";
import { VERSION } from "./version";

export const app = new Hono<{ Bindings: Env }>();

// Every origin is allowed: keys are bearer tokens, not cookies.
const corsMiddleware = cors({
  origin: "*",
  allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowHeaders: ["Authorization", "Content-Type", "Femtocms-Message"],
});
app.use("/api/*", corsMiddleware);
app.use("/media/*", corsMiddleware);
// OAuth discovery and the token endpoint are called from apps; the authorize page is a top-level browser page (no CORS).
app.use("/.well-known/*", corsMiddleware);
app.use("/oauth/token", corsMiddleware);

/** What femtocms is and where its API lives; `GET /api` adds whether a site is attached. */
function siteInfo(c: Context<{ Bindings: Env }>) {
  const origin = new URL(c.req.url).origin;
  return { name: "femtocms", site: c.env.SITE_NAME, version: VERSION, api: `${origin}/api`, mcp: `${origin}/mcp` };
}

// With a site attached, "/" is the site; without one it stays the introduction (0.8.0 clients read it).
app.get("/", async (c) => (c.env.ASSETS ? serveSite(c) : c.json(siteInfo(c))));
// Public, before the auth middleware: a key (valid or not) changes nothing here.
app.get("/api", (c) => c.json({ ...siteInfo(c), siteServing: Boolean(c.env.ASSETS) }));

// The LP embed script: two lines of HTML on any page render a collection as a news list.
app.get("/embed.js", () =>
  new Response(EMBED, {
    headers: {
      "Content-Type": "text/javascript; charset=utf-8",
      "Cache-Control": "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
      "Access-Control-Allow-Origin": "*",
    },
  }));

// The filename segment is cosmetic (for humans and downloads); the id alone identifies the file.
// `?v=<n>` picks a version (immutable); without it, or when that version is gone, the latest is served with a short cache.
// A private file opens with `Authorization: Bearer <key>` of a user who may open it, or with a signed link (`exp`, `sig`);
// anyone else gets the 404 of a missing file. Public files ignore both. Hono runs this GET handler for HEAD too.
app.get("/media/:id/:filename?", (c) => {
  const url = new URL(c.req.url);
  return serveMedia(createCtx(c.env, url.origin, "public"), c.req.param("id"), {
    version: url.searchParams.get("v"), range: c.req.header("Range") ?? null, ifRange: c.req.header("If-Range") ?? null,
    ifNoneMatch: c.req.header("If-None-Match") ?? null, head: c.req.method === "HEAD",
    exp: url.searchParams.get("exp"), sig: url.searchParams.get("sig"),
  }, () => keyCaller(c.env, c.req.url, c.req.header("Authorization") ?? null, c.req.header("CF-Connecting-IP") ?? null, waitUntilOf(c)));
});

/** A public XML document (feed, sitemap): cached like a public API read, with a weak ETag that answers 304. */
async function xmlResponse(body: string, type: string, ifNoneMatch: string | undefined): Promise<Response> {
  const etag = await weakEtag(body);
  if (etagMatches(ifNoneMatch, etag)) {
    return new Response(null, { status: 304, headers: { ETag: etag, "Cache-Control": PUBLIC_CACHE_CONTROL } });
  }
  return new Response(body, {
    headers: { "Content-Type": `${type}; charset=utf-8`, "Cache-Control": PUBLIC_CACHE_CONTROL, ETag: etag, "Access-Control-Allow-Origin": "*" },
  });
}

// Every public entry that has a page (a collection href). Registered before /feed/:collection, which would take it.
app.get("/feed/sitemap.xml", async (c) => {
  const url = new URL(c.req.url);
  return xmlResponse(await renderSitemap(createCtx(c.env, url.origin, "public")), "application/xml", c.req.header("If-None-Match"));
});

// RSS for a public list collection. Same visibility and cache rules as a public API read; errors are plain text.
app.get("/feed/:collection", async (c) => {
  const url = new URL(c.req.url);
  try {
    const body = await renderFeed(createCtx(c.env, url.origin, "public"), c.req.param("collection"), `${url.origin}${url.pathname}`);
    return await xmlResponse(body, "application/rss+xml", c.req.header("If-None-Match"));
  } catch (err) {
    if (!(err instanceof FemtoError)) throw err;
    return new Response(`${err.message}\n`, {
      status: err.status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
    });
  }
});

// Token-gated draft page: the token is the credential, so no auth middleware. Errors are plain text, never cached.
app.get("/preview/:token", async (c) => {
  try {
    const { collection, entry } = await loadPreview(createCtx(c.env, new URL(c.req.url).origin, "public"), c.req.param("token"));
    return new Response(renderPreviewPage(collection, entry), {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "private, no-store",
        "X-Robots-Tag": "noindex",
        "Content-Security-Policy": "default-src 'none'; img-src 'self' https: data:; style-src 'unsafe-inline'",
      },
    });
  } catch (err) {
    if (!(err instanceof FemtoError)) throw err;
    return new Response(`${err.message}\n`, {
      status: err.status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" },
    });
  }
});

app.use("/api/*", authMiddleware);
app.route("/api", api);
app.route("/mcp", mcpApp);
app.route("/", oauthApp);

app.notFound((c) => {
  const method = c.req.method;
  if (c.env.ASSETS && (method === "GET" || method === "HEAD") && !isKeptPath(new URL(c.req.url).pathname)) return serveSite(c);
  return errorResponse(new FemtoError("not_found", "Not found", { hint: "Call GET /api/collections to see the available collections." }));
});
app.onError((err) => errorResponse(err));

// The rebuild webhook's minute cron (Build Output declares the schedule). Without a webhook URL it reads one setting.
const scheduled: ExportedHandlerScheduledHandler<Env> = (_event, env, ctx) => {
  ctx.waitUntil(runWebhook(createCtx(env, "", "public")));
};

export default { fetch: app.fetch, scheduled };
