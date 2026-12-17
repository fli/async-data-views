import { defineDerivedResource } from "async-data-views";
import { course } from "./course.ts";
import { string } from "./fixtures.ts";
export const summary = defineDerivedResource({
  id: "summary",
  keySchema: string,
  dependencies: { left: course, right: course },
  getKeys: (id) => ({ left: id, right: id + "2" }),
}).select(({ left, right }) => left.title + right.title);
