import type { FieldType } from "../../worker/src/core/types";

/** A built-in collection definition that `femtocms collections create --preset <name>` starts from. */
export interface CollectionPreset {
  name: string;
  label: string;
  description: string;
  fields: { name: string; type: FieldType; required?: boolean; maxLength?: number }[];
}

export const PRESETS: Record<string, CollectionPreset> = {
  news: {
    name: "news",
    label: "News",
    description: "Announcements on the landing page: a short title, an optional photo and a markdown body.",
    fields: [
      { name: "title", type: "text", required: true, maxLength: 80 },
      { name: "photo", type: "image" },
      { name: "body", type: "markdown" },
    ],
  },
};
