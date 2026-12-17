import {
  defineSchema,
  defineResource,
  defineCommand,
  createScope,
  createResourceSnapshot,
  type ResourceSnapshot,
  type Scope,
  type CommandResponse,
} from "async-data-views";
import { useViewSnapshot, useResourceView } from "async-data-views/react";
import { string, number, compare, record } from "./fixtures.ts";

const courseRawDataSchema = defineSchema({
  parse(raw: unknown) {
    const row = record(raw);
    return {
      title: string.parse(row["title"]),
      structure: string.parse(row["structure"]),
    } as const;
  },
});
export const course = defineResource({
  id: "course",
  keySchema: string,
  rawDataSchema: courseRawDataSchema,
  compareRevisions: compare,
}).decode(
  (raw) => ({ title: raw.title, structure: BigInt(raw.structure) }) as const,
);
export const lesson = defineResource({
  id: "lesson",
  keySchema: string,
  rawDataSchema: courseRawDataSchema,
  compareRevisions: compare,
}).decode(
  (raw) => ({ title: raw.title, structure: BigInt(raw.structure) }) as const,
);
const titleInputSchema = defineSchema({
  parse(raw: unknown) {
    const value = record(raw);
    if (Object.keys(value).length !== 1) {
      throw new TypeError("Expected only a title");
    }
    return { title: string.parse(value["title"]) };
  },
});
export const renameCourse = defineCommand({
  id: "course.rename",
  target: course,
  inputSchema: titleInputSchema,
  outputSchema: string,
}).prepare(({ target, input }) => ({
  courseId: target.key,
  title: input.title,
  expectedRevision: target.revision,
}));
export const moveLesson = defineCommand({
  id: "course.move",
  target: course,
  inputSchema: string,
  outputSchema: string,
}).prepare(({ target, input }) => ({
  courseId: target.key,
  destination: input,
  expectedStructure: target.data.structure.toString(),
}));
export const createCourse = defineCommand({
  id: "course.create",
  target: "scope",
  inputSchema: titleInputSchema,
  outputSchema: number,
}).prepare(({ input }) => ({ title: input.title }));
export function makeCourseSnapshot(
  id: string,
  revision: string,
  title: string,
  structure = "1",
) {
  return createResourceSnapshot({
    resource: course,
    key: id,
    revision,
    rawData: { title, structure },
  });
}
export type Send = (args: {
  readonly operationId: string;
  readonly payload: {
    readonly courseId: string;
    readonly expectedRevision: string;
    readonly title: string;
  };
}) => Promise<CommandResponse<string>>;
export function open(args: {
  readonly read: (id: string) => Promise<ResourceSnapshot<typeof course>>;
  readonly send: Send;
  readonly listen?: (publish: (item: ResourceSnapshot) => void) => void;
  readonly scopeKey?: string;
}): Scope {
  return createScope({
    scopeKey: args.scopeKey ?? "viewer",
    bindings: [
      course.bind({
        maxBatchSize: 1,
        read: async ({ keys: [id] }) => [await args.read(id)],
      }),
      renameCourse.bind({ execute: args.send, recover: args.send }),
      createCourse.bind({
        execute: async ({ payload }) => ({
          status: "committed",
          output: payload.title.length,
          snapshots: [],
        }),
      }),
    ],
    sources: [
      ({ publish }) => {
        args.listen?.(publish);
        return () => {};
      },
    ],
  });
}
export function useCourseEditor(scope: Scope, courseId: string) {
  const view = useResourceView({ scope, resource: course, key: courseId });
  const snapshot = useViewSnapshot({ view });
  return { view, snapshot };
}
