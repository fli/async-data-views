import {
  defineSchema,
  createResourceSnapshot,
  createScope,
  defineCommand,
  definePaginatedResource,
  defineResource,
  defineDerivedResource,
  type Scope,
  executeCommand,
  type CommandOperation,
} from "async-data-views";
import { useResourceView, useViewSnapshot } from "async-data-views/react";
import { compare, number, record, string } from "./fixtures.ts";

const leaf = defineResource({
  id: "number",
  keySchema: number,
  rawDataSchema: number,
  compareRevisions: compare,
}).decode((value) => value);
const numericPage = defineResource({
  id: "numeric.page",
  keySchema: number,
  rawDataSchema: number,
  compareRevisions: compare,
}).decode((value) => ({ items: [value], nextCursor: value + 1 }));
const pages = definePaginatedResource({
  id: "pages",
  keySchema: number,
  getPageKey: ({ key, cursor }) => cursor ?? key,
  page: numericPage,
});
const write = defineCommand({
  id: "set",
  target: leaf,
  inputSchema: number,
  outputSchema: number,
}).prepare(({ target, input }) => ({ id: target.key, value: input }));
const scope = createScope({
  scopeKey: "viewer",
  bindings: [
    leaf.bind({
      maxBatchSize: 1,
      async read({ keys: [key] }) {
        return [
          createResourceSnapshot({
            resource: leaf,
            key,
            revision: "1",
            rawData: key + 1,
          }),
        ];
      },
    }),
    numericPage.bind({
      maxBatchSize: 1,
      async read({ keys: [key] }) {
        return [
          createResourceSnapshot({
            resource: numericPage,
            key,
            revision: "1",
            rawData: key,
          }),
        ];
      },
    }),
    write.bind({
      async execute({ payload }) {
        return { status: "committed", output: payload.value, snapshots: [] };
      },
    }),
  ],
});

export function useNumericViews() {
  const view = useResourceView({ scope, resource: leaf, key: 1 });
  const list = useResourceView({ scope, resource: pages, key: 0 });
  const snapshot = useViewSnapshot({ view });
  const page = useViewSnapshot({ view: list });
  return {
    value: snapshot.data satisfies number,
    items: page.data.items satisfies readonly number[],
    save: (value: number) =>
      executeCommand({
        command: write,
        target: snapshot,
        input: value,
      }) satisfies CommandOperation<typeof write>,
    more: list.canLoadMore ? () => list.update({ type: "load-more" }) : null,
  };
}

const tags = defineSchema({
  parse(input: unknown) {
    const values = record(input)["tags"];
    if (!Array.isArray(values)) {
      throw new TypeError("Expected tags");
    }
    return { tags: values.map((value: unknown) => string.parse(value)) };
  },
});
const library = defineResource({
  id: "tags",
  keySchema: tags,
  rawDataSchema: tags,
  compareRevisions: compare,
}).decode((value) => value);
const allTags = defineDerivedResource({
  id: "all-tags",
  keySchema: tags,
  dependencies: { library },
  getKeys: (key) => ({ library: key }),
}).select(({ library: value }) => value.tags);
const replaceTags = defineCommand({
  id: "tags.replace",
  target: library,
  inputSchema: tags,
  outputSchema: number,
}).prepare(({ input, target }) => ({
  tags: input.tags,
  revision: target.revision,
}));
export const tagBinding = library.bind({
  maxBatchSize: 50,
  async read({ keys }) {
    return keys.map((key) =>
      createResourceSnapshot({
        resource: library,
        key,
        revision: "1",
        rawData: key,
      }),
    );
  },
});
export function useTags(owner: Scope) {
  const view = useResourceView({
    scope: owner,
    resource: library,
    key: { tags: ["A"] },
  });
  const snapshot = useViewSnapshot({ view });
  const list = useResourceView({
    scope: owner,
    resource: allTags,
    key: snapshot.key,
  });
  const input = useViewSnapshot({ view: list }).data;
  return () =>
    executeCommand({
      command: replaceTags,
      target: snapshot,
      input: { tags: input },
    });
}
