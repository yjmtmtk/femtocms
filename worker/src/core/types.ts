export type FieldType =
  | "text" | "textarea" | "markdown" | "number" | "boolean" | "datetime"
  | "select" | "image" | "file" | "reference" | "list" | "json";

export interface FieldDef {
  name: string;
  type: FieldType;
  label?: string;
  description?: string;
  required?: boolean;
  default?: unknown;
  maxLength?: number;
  pattern?: string;
  /** No two entries of the collection (trash included) may hold the same value. text and number, top level only. */
  unique?: boolean;
  /**
   * Keeps lists that filter on this field fast. `true` serves the default order (newest first); `{ sort }` serves lists that
   * also pass that `sort=` value. `false` means none. Top level, fields a list can filter with `=`; at most 5 per collection.
   */
  index?: boolean | { sort: string };
  /**
   * number fields only (integer: true), top level: the sum of this field over the entries of a group must stay within
   * min..max. `by` names the reference or select field that makes the groups; without it the whole collection is one group.
   * At most one per collection; never in a single.
   */
  balance?: { by?: string; min?: number; max?: number };
  min?: number;
  max?: number;
  integer?: boolean;
  options?: string[];
  multiple?: boolean;
  /** file only: the media types allowed (`type/subtype`, `type/*` or `.ext`); without it any file is accepted. */
  accept?: string[];
  /** file and image only: the most bytes a media item put into this field may have; without it any size is accepted. */
  maxSize?: number;
  collection?: string;
  fields?: FieldDef[];
  /** Update input only (top-level fields): the field's current name, whose stored values move to `name`. Never stored. */
  renamedFrom?: string;
}

export interface CollectionInput {
  name: string;
  label?: string;
  description?: string;
  kind?: "list" | "single";
  public?: boolean;
  /** Closed to every "*" entry of a role table: only users who name the collection, managers and admins reach it. Default false. */
  restricted?: boolean;
  /** Absolute URL template of an entry's page on the site (e.g. https://example.com/news/{slug}); null clears it on update. */
  href?: string | null;
  fields: FieldDef[];
}

export interface Collection {
  id: string;
  name: string;
  label: string | null;
  description: string | null;
  kind: "list" | "single";
  public: boolean;
  restricted: boolean;
  href: string | null;
  fields: FieldDef[];
  createdAt: string;
  updatedAt: string;
}

export type Status = "draft" | "published";

export interface EntryRecord {
  id: string;
  collectionId: string;
  slug: string | null;
  status: Status;
  data: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  publishedAt: string | null;
  /** When a published entry stops being shown to the public and read keys (null: never). The status stays published. */
  unpublishAt: string | null;
  /** Id of the user who created the entry; null for imported entries and internal contexts (nobody's). */
  createdBy: string | null;
  /** Id of the user who last changed the content; null when unknown and for internal contexts. */
  updatedBy: string | null;
  /** A draft that someone asked to have reviewed (review_requested_at is set); always false for published entries. */
  reviewRequested: boolean;
}

export interface MediaRecord {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
  width: number | null;
  height: number | null;
  alt: string;
  /** The current version number: 1 until the file is replaced. */
  version: number;
  createdAt: string;
  /** `false` for a public file; for a private one the name of the collection it belongs to. Set at upload. */
  private: false | string;
  /** The uploader's user id; null when unknown. Shown (as a name) only in the staff media list. */
  createdBy?: string | null;
}
