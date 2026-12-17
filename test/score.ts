import {
  defineSchema,
  createResourceSnapshot,
  defineCommand,
  defineResource,
  type ResourceSnapshot,
  type Scope,
} from "async-data-views";
import { readForClient } from "async-data-views/next";
import { useResourceView, useViewSnapshot } from "async-data-views/react";
import { compare, number, string, Slot } from "./fixtures.ts";

export const score = defineResource({
  id: "score",
  keySchema: string,
  rawDataSchema: defineSchema({
    parse(value: unknown) {
      const parsed = number.parse(value);
      if (!Number.isSafeInteger(parsed)) {
        throw new TypeError("Expected an integer score");
      }
      return parsed;
    },
  }),
  compareRevisions: compare,
}).decode((value) => value);

export function scoreSnapshot(
  key: string,
  revision: number,
  rawData = revision,
) {
  return createResourceSnapshot({
    resource: score,
    key,
    revision: String(revision),
    rawData,
  });
}

export const change = defineCommand({
  id: "score.change",
  target: score,
  inputSchema: number,
  outputSchema: number,
}).prepare(({ target, input }) => ({
  key: target.key,
  expectedRevision: target.revision,
  previous: target.data,
  value: input,
}));

export function readScore(scope: Scope, key: string) {
  return readForClient({ scope, resource: score, key });
}

export function scoreSource() {
  const publish = new Slot<(row: ResourceSnapshot) => void>();
  return {
    connect: (options: {
      readonly publish: (row: ResourceSnapshot) => void;
    }) => {
      publish.current = options.publish;
      return () => {};
    },
    publish: (key: string, revision: number, data = revision) => {
      publish.current(scoreSnapshot(key, revision, data));
    },
  };
}

export function useScore(scope: Scope, key: string) {
  const view = useResourceView({ scope, resource: score, key });
  const snapshot = useViewSnapshot({ view });
  return { view, snapshot };
}

export async function evictScores(scope: Scope) {
  await Promise.all(
    Array.from({ length: 257 }, (_, index) => readScore(scope, String(index))),
  );
}
