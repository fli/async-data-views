import { defineResource, definePaginatedResource } from "async-data-views";
import { string, compare } from "./fixtures.ts";
export const page = defineResource({
  id: "page",
  keySchema: string,
  rawDataSchema: string,
  compareRevisions: compare,
}).decode((s) => ({ items: [s], nextCursor: s.endsWith("1") ? "2" : null }));
export const pages = definePaginatedResource({
  id: "library",
  keySchema: string,
  page,
  getPageKey: ({ key, cursor }) => key + (cursor ?? "1"),
});
