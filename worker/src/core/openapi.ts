import {
  body, commonPaths, commonSchemas, infoDescription, MEMBER, noContent, ok, operation, OPTIONAL_AUTH, pathParam, queryParam,
} from "./openapi-common";
import { fieldToJsonSchema, objectSchema, pascalCase, ref, type JsonSchema } from "./openapi-fields";
import type { Collection, FieldDef } from "./types";
import { VERSION } from "../version";

// fieldToJsonSchema lives in openapi-fields.ts and the collection-independent parts in openapi-common.ts so this
// file stays focused on turning collections into schemas and paths.
export { fieldToJsonSchema };

type Obj = Record<string, unknown>;

interface Names { entry: string; data: string; write: string }

/** `<Name>Entry` / `<Name>Data` / `<Name>DataWrite`, sanitized for hyphens and made unique across collections. */
function componentNames(collections: Collection[]): Map<string, Names> {
  const used = new Set(Object.keys(commonSchemas()));
  const out = new Map<string, Names>();
  for (const c of collections) {
    let base = pascalCase(c.name) || "Collection";
    for (let i = 2; [`${base}Entry`, `${base}Data`, `${base}DataWrite`].some((n) => used.has(n)); i++) base = `${pascalCase(c.name)}${i}`;
    const names = { entry: `${base}Entry`, data: `${base}Data`, write: `${base}DataWrite` };
    Object.values(names).forEach((n) => used.add(n));
    out.set(c.name, names);
  }
  return out;
}

const SORTABLE_BUILTIN = ["createdAt", "updatedAt", "publishedAt", "slug"];
const isFilterable = (f: FieldDef) => f.type !== "list" && f.type !== "json";

function collectionSchemas(c: Collection, n: Names): Record<string, JsonSchema> {
  const required = c.fields.filter((f) => f.required).map((f) => f.name);
  const markdown = c.fields.filter((f) => f.type === "markdown").map((f) => f.name);
  return {
    [n.write]: {
      ...objectSchema(c.fields, "write"),
      description:
        "Fields to write. Fields marked required" + (required.length ? ` (${required.join(", ")})` : "") +
        " are NOT enforced here: they are only checked when the entry is published (status published, or POST .../publish), " +
        "so drafts may be incomplete. Types, lengths and ranges are always validated. null clears a field.",
    },
    [n.data]: { ...objectSchema(c.fields, "read"), description: "Stored field values. image fields are ApiMedia objects, reference fields are entry ids." },
    [n.entry]: {
      type: "object",
      properties: {
        id: { type: "string", pattern: "^e_[0-9a-z]{12}$" }, slug: { type: ["string", "null"] },
        status: { type: "string", enum: ["draft", "published"] },
        createdAt: { type: "string", format: "date-time" }, updatedAt: { type: "string", format: "date-time" },
        publishedAt: { type: ["string", "null"], format: "date-time" },
        reviewRequested: {
          type: "boolean",
          description: "A draft someone asked to have reviewed (see POST .../review). Present only for admin and member keys.",
        },
        createdBy: {
          type: ["string", "null"],
          description: "Name of the key that created the entry (null for entries made before member keys existed or imported). Present only for admin and member keys.",
        },
        updatedBy: {
          type: ["string", "null"],
          description: "Name of the key that last saved the entry's content (null when unknown). Present only for admin and member keys.",
        },
        data: ref(n.data),
        html: {
          type: "object", description: "Rendered HTML of each markdown field (raw HTML in the source is escaped).",
          properties: Object.fromEntries(markdown.map((m) => [m, { type: "string" }])),
        },
        expanded: {
          type: "array", items: { type: "string" },
          description: "Present only when expand replaced something: the reference fields whose data value is the referenced entry (or entries) instead of ids.",
        },
      },
      required: ["id", "slug", "status", "createdAt", "updatedAt", "publishedAt", "data", "html"],
    },
  };
}

function listParameters(c: Collection): Obj[] {
  const fieldNames = c.fields.filter(isFilterable).map((f) => f.name);
  const sortable = [...c.fields.filter((f) => isFilterable(f) && !(f.type === "select" && f.multiple)).map((f) => f.name), ...SORTABLE_BUILTIN];
  const references = c.fields.filter((f) => f.type === "reference").map((f) => f.name);
  return [
    queryParam("limit", "Page size (default 10, max 100).", { type: "integer", minimum: 1, maximum: 100, default: 10 }),
    queryParam("offset", "Rows to skip.", { type: "integer", minimum: 0, default: 0 }),
    queryParam("sort", `Comma-separated keys, "-" prefix for descending (e.g. -publishedAt,title). Keys: ${sortable.join(", ")}. Default: -publishedAt, then -createdAt.`),
    queryParam("filter[field]", `Equality filter on a field (e.g. filter[category]=info). Fields: ${[...fieldNames, ...SORTABLE_BUILTIN].join(", ")}.`),
    queryParam("filter[field][op]", "Operator filter: op is one of eq, ne, lt, lte, gt, gte, contains, in (in takes comma-separated values). Which operators apply depends on the field type; datetimes are ISO 8601, booleans true/false."),
    queryParam("fields", `Comma-separated field names to include in data (and html).${fieldNames.length ? ` Fields: ${c.fields.map((f) => f.name).join(", ")}.` : ""}`),
    queryParam("expand", references.length
      ? `Comma-separated reference fields to return as entry objects instead of ids (null when missing, trashed or not readable). Reference fields: ${references.join(", ")}.`
      : "Comma-separated reference fields to expand (this collection has none)."),
    queryParam("status", "Admin and member keys only (other callers always get published): published (default), draft, pending (drafts with a review request) or all.", { type: "string", enum: ["published", "draft", "pending", "all"], default: "published" }),
    queryParam("after", "Entry id or slug: only entries after it in this sort order (limit=1 gives the next one). total counts what is after it. Not with before."),
    queryParam("before", "Entry id or slug: only entries before it in this sort order, still returned in list order (limit=1 gives the previous one). Not with after."),
  ];
}

function collectionPaths(c: Collection, n: Names): Record<string, Obj> {
  const entry = ref(n.entry);
  const idParam = pathParam("id", `Entry id (e_...) or slug in "${c.name}"`);
  const slugProp = { slug: { type: ["string", "null"], pattern: "^[a-z0-9][a-z0-9-]{0,63}$", description: "Optional unique URL slug." } };
  const publishedAt = { publishedAt: { type: "string", format: "date-time", description: "Defaults to the time of publishing." } };
  const tags = { tags: [c.name] };
  const readOnly = (summary: string, schema: JsonSchema, parameters: Obj[], errors: number[] = [404]) =>
    operation(summary, OPTIONAL_AUTH, ok("OK", schema), { ...tags, parameters }, errors);
  const entryParams = [idParam, listParameters(c).find((p) => p.name === "fields")!, listParameters(c).find((p) => p.name === "expand")!,
    queryParam("preview", "Preview token from POST .../preview: lets a draft be read without a key (responses are never cached).")];
  const lifecycle = (action: "publish" | "unpublish") => ({
    post: operation(action === "publish" ? "Publish (validates required fields; clears a review request)" : "Unpublish (back to draft)", MEMBER, ok("Entry", entry),
      { ...tags, description: "Admin key, or a member key with publish.", parameters: [idParam] }, [404, 409, 422]),
  });
  const review = {
    post: operation("Ask for review of a draft (it stays a draft; publishing clears the request)", MEMBER, ok("Entry", entry),
      { ...tags, description: "Admin key, or a member key that may edit the draft. Repeating it changes nothing. A published entry gives 400.", parameters: [idParam] }, [400, 404, 409]),
    delete: operation("Withdraw the review request", MEMBER, ok("Entry", entry),
      { ...tags, description: "Admin key, or a member key that may edit the draft.", parameters: [idParam] }, [400, 404, 409]),
  };
  const preview = {
    post: operation("Create a preview URL for a draft", MEMBER,
      ok("Preview", { type: "object", properties: { url: { type: "string" }, token: { type: "string" }, expiresAt: { type: "string", format: "date-time" } }, required: ["url", "token", "expiresAt"] }),
      { ...tags, description: "Admin or member key.", parameters: [idParam], requestBody: { required: false, content: { "application/json": { schema: { type: "object", properties: { ttlSeconds: { type: "integer", minimum: 1, maximum: 2592000, description: "Default 24 hours." } } } } } } },
      [404, 422]),
  };
  const revisionId = pathParam("revisionId", "Revision id (r_...), from the revision list");
  const revisions = {
    [`/api/${c.name}/{id}/revisions`]: {
      get: operation("List an entry's earlier versions, newest first", MEMBER,
        ok("Revisions", { type: "object", properties: { items: { type: "array", items: ref("RevisionSummary") } }, required: ["items"] }),
        { ...tags, description: "Admin or member key. Also works for an entry in the trash.", parameters: [idParam] }, [404]),
    },
    [`/api/${c.name}/{id}/revisions/{revisionId}`]: {
      get: operation("Read one earlier version, with its data", MEMBER, ok("Revision", ref("Revision")),
        { ...tags, description: "Admin or member key. Also works for an entry in the trash.", parameters: [idParam, revisionId] }, [404]),
    },
    [`/api/${c.name}/{id}/revisions/{revisionId}/restore`]: {
      post: operation("Restore an earlier version (data, slug and publication date); the status stays as it is", MEMBER, ok("Entry", entry),
        {
          ...tags, parameters: [idParam, revisionId],
          description: "Admin key, or a member key who may edit the entry in its current state. Restoring never changes whether the entry is published, " +
            "and the version it replaces is kept as a revision, so a restore can be undone. An entry in the trash gives 404: restore it from the trash first.",
        }, [404, 409, 422]),
    },
  };
  const idBase = `/api/${c.name}/{id}`;

  if (c.kind === "single") {
    return {
      [`/api/${c.name}`]: {
        get: readOnly(`Get the ${c.name} entry`, entry, listParameters(c).filter((p) => p.name === "fields" || p.name === "expand")),
        put: operation("Create or replace the single entry's data (replaces data, not a merge)", MEMBER, ok("Entry", entry), {
          ...tags,
          description: "Admin key, or a member key: with no entry yet the create rule applies, otherwise the edit rule for its current status, plus publish when status changes.",
          requestBody: body({
            type: "object",
            properties: { data: ref(n.write), status: { type: "string", enum: ["draft", "published"], description: "Keeps the current status when omitted (draft for a new entry)." } },
            required: ["data"],
          }),
        }, [409, 422]),
      },
      [`${idBase}/publish`]: lifecycle("publish"),
      [`${idBase}/unpublish`]: lifecycle("unpublish"),
      [`${idBase}/review`]: review,
      [`${idBase}/preview`]: preview,
      ...revisions,
    };
  }
  return {
    [`/api/${c.name}`]: {
      get: readOnly(`List ${c.name} entries`, { type: "object", properties: { items: { type: "array", items: entry }, total: { type: "integer" }, limit: { type: "integer" }, offset: { type: "integer" } }, required: ["items", "total", "limit", "offset"] }, listParameters(c), []),
      post: operation(`Create a ${c.name} entry (draft unless status is published)`, MEMBER, ok("Created", entry, "201"), {
        ...tags,
        description: "Admin key, or a member key with write_drafts or publish for a draft; status published needs publish.",
        requestBody: body({
          type: "object",
          properties: { data: ref(n.write), ...slugProp, status: { type: "string", enum: ["draft", "published"], default: "draft" }, ...publishedAt },
          required: ["data"],
        }),
      }, [409, 422]),
    },
    [idBase]: {
      get: readOnly(`Get a ${c.name} entry`, entry, entryParams),
      patch: operation("Update an entry: data is merged over the stored data (send null to clear a field); status is unchanged", MEMBER, ok("Entry", entry), {
        ...tags, parameters: [idParam],
        description: "Admin key, or a member key: write_drafts for its own drafts, edit_others for other drafts, edit_published for published entries.",
        requestBody: body({ type: "object", properties: { data: ref(n.write), ...slugProp, ...publishedAt } }),
      }, [404, 409, 422]),
      delete: operation("Move the entry to the trash", MEMBER, noContent, {
        ...tags, parameters: [idParam],
        description: "Admin key, or a member key who may edit the entry (a published entry needs edit_published and publish).",
      }, [404, 409]),
    },
    [`${idBase}/publish`]: lifecycle("publish"),
    [`${idBase}/unpublish`]: lifecycle("unpublish"),
    [`${idBase}/review`]: review,
    [`${idBase}/preview`]: preview,
    ...revisions,
  };
}

/** OpenAPI 3.1 document for the given (already role-filtered) collections. */
export function buildOpenApi(collections: Collection[], origin: string, siteName = "femtocms"): object {
  const names = componentNames(collections);
  const schemas: Record<string, JsonSchema> = commonSchemas();
  const paths: Record<string, Obj> = {};
  for (const c of collections) {
    const n = names.get(c.name)!;
    Object.assign(schemas, collectionSchemas(c, n));
    Object.assign(paths, collectionPaths(c, n));
  }
  Object.assign(paths, commonPaths(siteName));
  return {
    openapi: "3.1.0",
    info: { title: `femtocms — ${siteName}`, version: VERSION, description: infoDescription(siteName) },
    servers: [{ url: origin }],
    tags: collections.map((c) => ({ name: c.name, ...(c.description ? { description: c.description } : {}) })),
    paths,
    components: {
      securitySchemes: {
        bearer: { type: "http", scheme: "bearer", description: "fcms_admin_... (full access), fcms_member_... (a team member, limited by its permissions) or fcms_read_... (read-only). Optional for public reads." },
      },
      schemas,
    },
  };
}
