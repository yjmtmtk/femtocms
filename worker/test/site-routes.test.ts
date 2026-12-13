import { expect, it } from "vitest";
import { assetPathFor, matchRoute, type SiteRoutes } from "../src/site/routes";

const routes: SiteRoutes = [
  { pattern: "/news/{slug}", collection: "news", param: "slug", page: "news.html", origin: "https://cafe.test" },
  { pattern: "/works/{id}/detail", collection: "works", param: "id", page: "works/detail.html", origin: "https://cafe.test" },
];

it("assetPathFor turns a page file into the path the assets serve it at", () => {
  expect(assetPathFor("news.html")).toBe("/news");
  expect(assetPathFor("a/index.html")).toBe("/a/");
  expect(assetPathFor("index.html")).toBe("/");
  expect(assetPathFor("blog/post.html")).toBe("/blog/post");
});

it("matchRoute gives the route and the decoded key", () => {
  expect(matchRoute(routes, "/news/spring-sale")).toEqual({ route: routes[0], key: "spring-sale" });
  expect(matchRoute(routes, "/news/%E6%98%A5")).toEqual({ route: routes[0], key: "春" });
  expect(matchRoute(routes, "/works/e_123/detail")).toEqual({ route: routes[1], key: "e_123" });
});

it("matchRoute: no match for other shapes, an empty key, a nested path or a broken escape", () => {
  for (const p of ["/news", "/news/", "/news/a/b", "/newsx/a", "/works/e_1", "/news/%E0%A4%A", "/x/news/a"]) {
    expect(matchRoute(routes, p), p).toBeNull();
  }
});

it("a pattern's literal parts are taken literally", () => {
  const dotted: SiteRoutes = [{ pattern: "/n.s/{slug}", collection: "n", param: "slug", page: "n.html", origin: "https://cafe.test" }];
  expect(matchRoute(dotted, "/nXs/a")).toBeNull();
  expect(matchRoute(dotted, "/n.s/a")?.key).toBe("a");
});
