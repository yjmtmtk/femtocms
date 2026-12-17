import { createExecutionContext, env, SELF, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bootstrapSql } from "../src/core/key-format";
import * as markdownModule from "../src/core/markdown";
import { app } from "../src/index";
import { fixtures } from "./fixtures/images";

// Markdown fields come as their source unless the read asks with html=1, which gives them only as HTML.
const K = "fcms_" + "h".repeat(32);
const NOW = "2026-12-17T00:00:00.000Z";
const ORIGIN = "https://cms.test";

interface Opts { body?: unknown; key?: string }
const api = (method: string, path: string, { body, key }: Opts = {}) =>
  SELF.fetch(`${ORIGIN}${path}`, {
    method,
    headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (res: Response): Promise<any> => res.json();

const authors = { name: "authors", fields: [{ name: "name", type: "text" }, { name: "bio", type: "markdown" }] };
const posts = {
  name: "posts",
  fields: [
    { name: "title", type: "text" },
    { name: "body", type: "markdown" },
    { name: "gallery", type: "list", fields: [{ name: "caption", type: "markdown" }] },
    { name: "ref", type: "reference", collection: "authors" },
  ],
};
const page = { name: "page", kind: "single", fields: [{ name: "title", type: "text" }, { name: "body", type: "markdown" }] };

let mediaId = "";
let authorId = "";
let postId = "";

beforeEach(async () => {
  await env.DB.exec(await bootstrapSql(K, NOW));
  for (const c of [authors, posts, page]) expect((await api("POST", "/api/collections", { key: K, body: c })).status).toBe(201);
  const up = await api("POST", "/api/media", { key: K, body: { base64: btoa(String.fromCharCode(...fixtures.png)), filename: "a.png" } });
  mediaId = (await json(up)).id;
  authorId = (await json(await api("POST", "/api/authors", { key: K, body: { data: { name: "Hanako", bio: "I *write*." }, slug: "hanako", status: "published" } }))).id;
  postId = (await json(await api("POST", "/api/posts", {
    key: K,
    body: {
      slug: "a", status: "published",
      data: { title: "A", body: `**bold** ![](/media/${mediaId}/a.png)`, gallery: [{ caption: "*cap*" }], ref: authorId },
    },
  }))).id;
});
afterEach(() => vi.restoreAllMocks());

const BODY = () => `**bold** ![](/media/${mediaId}/a.png)`;

describe("Markdown fields as source or as HTML", () => {
  it("markdown is source by default", async () => {
    const list = await json(await api("GET", "/api/posts"));
    expect(list.items[0].data.body).toBe(BODY());
    expect(list.items[0]).not.toHaveProperty("html");
    const one = await json(await api("GET", "/api/posts/a"));
    expect(one.data.body).toBe(BODY());
    expect(one).not.toHaveProperty("html");
  });

  it("html=1 gives html only", async () => {
    for (const path of ["/api/posts?html=1", "/api/posts/a?html=1"]) {
      const body = await json(await api("GET", path));
      const e = body.items ? body.items[0] : body;
      expect(e.html.body).toContain("<strong>bold</strong>");
      expect(e.html.body).toContain(`${ORIGIN}/media/${mediaId}/a.png?v=1`);
      expect(e.data).not.toHaveProperty("body");
      expect(e.data.title).toBe("A");
      expect(e.data.gallery).toEqual([{ caption: "*cap*" }]);
      expect(Object.keys(e.html)).toEqual(["body"]);
    }
    expect((await json(await api("GET", "/api/posts?fields=title&html=1"))).items[0].html).toEqual({});
    expect((await json(await api("GET", "/api/posts/a?fields=title&html=1"))).html).toEqual({});
    // A stored value that is not a string has no HTML and stays in data.
    await env.DB.prepare("UPDATE entries SET data = json_set(data, '$.body', 42) WHERE id = ?").bind(postId).run();
    const odd = await json(await api("GET", "/api/posts/a?html=1"));
    expect(odd.data.body).toBe(42);
    expect(odd.html).toEqual({});
  });

  it("expanded entries follow html", async () => {
    const withHtml = await json(await api("GET", "/api/posts/a?expand=ref&html=1"));
    expect(withHtml.data.ref.html).toEqual({ bio: "<p>I <em>write</em>.</p>\n" });
    expect(withHtml.data.ref.data).not.toHaveProperty("bio");
    const plain = await json(await api("GET", "/api/posts?expand=ref"));
    expect(plain.items[0].data.ref.data.bio).toBe("I *write*.");
    expect(plain.items[0].data.ref).not.toHaveProperty("html");
  });

  it("write answers carry no html", async () => {
    const answers: Response[] = [];
    const created = await api("POST", "/api/posts", { key: K, body: { data: { title: "B", body: "*b*" }, slug: "b" } });
    answers.push(created.clone());
    const b = (await json(created)).id;
    answers.push(await api("PATCH", `/api/posts/${b}`, { key: K, body: { data: { body: "*b2*" } } }));
    answers.push(await api("POST", `/api/posts/${b}/review`, { key: K }));
    answers.push(await api("DELETE", `/api/posts/${b}/review`, { key: K }));
    answers.push(await api("POST", `/api/posts/${b}/publish`, { key: K }));
    answers.push(await api("POST", `/api/posts/${b}/unpublish`, { key: K }));
    const revs = await json(await api("GET", `/api/posts/${b}/revisions`, { key: K }));
    answers.push(await api("POST", `/api/posts/${b}/revisions/${revs.items[0].id}/restore`, { key: K }));
    answers.push(await api("PUT", "/api/page", { key: K, body: { data: { title: "P", body: "*p*" } } }));
    for (const res of answers) {
      expect(res.status).toBeLessThan(300);
      const e = await json(res);
      expect(e).not.toHaveProperty("html");
      expect(typeof e.data.body).toBe("string");
      expect(e.data.body).not.toContain("<");
    }
  });

  it("the default list renders nothing", async () => {
    await api("POST", "/api/posts", { key: K, body: { data: { title: "C", body: "*c*" }, status: "published" } });
    await api("POST", "/api/posts", { key: K, body: { data: { title: "D", body: "*c*" }, status: "published" } });
    const spy = vi.spyOn(markdownModule, "renderMarkdown");
    expect((await api("GET", "/api/posts?limit=100")).status).toBe(200);
    expect(spy).not.toHaveBeenCalled();
    expect((await api("GET", "/api/posts?limit=100&html=1")).status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(2); // two distinct bodies
  });

  it("fields as list embeds send them: built-ins always come, other names are ignored, an empty fields gives no field", async () => {
    const builtins = ["id", "slug", "status", "createdAt", "updatedAt", "publishedAt", "unpublishAt"];
    const spy = vi.spyOn(markdownModule, "renderMarkdown");
    const res = await api("GET", "/api/posts?limit=100&fields=publishedAt,slug,title,nope&html=1");
    expect(res.status).toBe(200);
    const e = (await json(res)).items[0];
    expect(e.data).toEqual({ title: "A" });
    expect(e.html).toEqual({});
    for (const k of builtins) expect(e).toHaveProperty(k);
    expect(e.slug).toBe("a");
    expect(spy).not.toHaveBeenCalled();
    for (const path of ["/api/posts?fields=&html=1", "/api/posts/a?fields=&html=1"]) {
      const r = await api("GET", path);
      expect(r.status).toBe(200);
      const body = await json(r);
      const one = body.items ? body.items[0] : body;
      expect(one.data).toEqual({});
      expect(one.html).toEqual({});
      for (const k of builtins) expect(one).toHaveProperty(k);
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it("a server-rendered title list renders no Markdown body; a list that names the body (hidden) still gets it as HTML", async () => {
    const render = async (body: string) => {
      const html = `<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8"><title>P</title></head><body>${body}</body></html>`;
      const ctx = createExecutionContext();
      const res = await app.fetch(new Request(`${ORIGIN}/api/render`, {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${K}` },
        body: JSON.stringify({ html, url: "https://lp.test/" }),
      }), env, ctx);
      await waitOnExecutionContext(ctx);
      return res.text();
    };
    const spy = vi.spyOn(markdownModule, "renderMarkdown");
    const list = await render(`<div data-femtocms="posts"><template><li><span data-field="title"></span></li></template></div>`);
    expect(list).toContain("<span data-field=\"title\">A</span>");
    expect(spy).not.toHaveBeenCalled();
    const hidden = await render(`<div data-femtocms="posts"><template><li><div hidden data-field="body"></div></li></template></div>`);
    expect(hidden).toContain("<strong>bold</strong>");
    expect(spy).toHaveBeenCalled();
  });

  it("server pages, the preview page, /api/render and feeds still render Markdown", async () => {
    const html = `<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8"><title>P</title></head><body><div data-femtocms-entry="posts" data-slug="a"></div></body></html>`;
    const ctx = createExecutionContext();
    const rendered = await app.fetch(new Request(`${ORIGIN}/api/render`, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${K}` },
      body: JSON.stringify({ html, url: "https://lp.test/" }),
    }), env, ctx);
    await waitOnExecutionContext(ctx);
    const out = await rendered.text();
    expect(out).toContain("<strong>bold</strong>");
    expect(out).not.toContain("**bold**");

    const draft = await json(await api("POST", "/api/posts", { key: K, body: { data: { title: "Dr", body: "_draft body_" } } }));
    const { url } = await json(await api("POST", `/api/posts/${draft.id}/preview`, { key: K }));
    const preview = await (await SELF.fetch(url)).text();
    expect(preview).toContain("<em>draft body</em>");

    const feed = await (await SELF.fetch(`${ORIGIN}/feed/posts`)).text();
    expect(feed).toContain("&lt;strong&gt;bold&lt;/strong&gt;");
  });
});
