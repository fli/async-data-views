import { createResourceSnapshot, defineResource } from "async-data-views";
import { compare, string } from "./fixtures.ts";

export const label = defineResource({
  id: "label",
  keySchema: string,
  rawDataSchema: string,
  compareRevisions: compare,
}).decode((value) => value);
export function labelSnapshot(key: string, revision: number, rawData: string) {
  return createResourceSnapshot({
    resource: label,
    key,
    revision: String(revision),
    rawData,
  });
}

export function bindLabel(load: (key: string) => Promise<string>) {
  let revision = 0;
  return label.bind({
    maxBatchSize: 1,
    async read({ keys: [key] }) {
      const next = ++revision;
      return [labelSnapshot(key, next, await load(key))];
    },
  });
}
