import { test } from "node:test";
import assert from "node:assert/strict";
import { useLayoutEffect, createElement as h, act } from "react";
import {
  createScope,
  createResourceSnapshot,
  definePaginatedResource,
  defineResource,
} from "async-data-views";
import { readForClient } from "async-data-views/next";
import {
  useViewSnapshot,
  useResourceView,
  type ResourceView,
} from "async-data-views/react";
import { render, container } from "./dom.ts";
import { Slot, tick, string, compare, serverValues } from "./fixtures.ts";
import { page, pages } from "./pages.ts";

function pageSnapshot(key: string, revision: string, rawData = key) {
  return createResourceSnapshot({ resource: page, key, revision, rawData });
}

void test("an empty transferred page can continue at cursor zero without another first-page read", async () => {
  const results = defineResource({
    id: "results.page",
    keySchema: string,
    rawDataSchema: string,
    compareRevisions: compare,
  }).decode((value) => ({
    items: value === "" ? [] : [value],
    nextCursor: value === "" ? 0 : null,
    total: 1,
  }));
  const resource = definePaginatedResource({
    getPageKey: ({ key, cursor }) => key + "/" + (cursor ?? "first"),
    id: "results",
    keySchema: string,
    page: results,
  });
  const keys: string[] = [];
  const binding = results.bind({
    maxBatchSize: 1,
    async read({ keys: [key] }) {
      keys.push(key);
      return [
        createResourceSnapshot({
          resource: results,
          key,
          revision: "1",
          rawData: key === "A/first" ? "" : "item",
        }),
      ];
    },
  });
  const server = createScope({ scopeKey: "viewer", bindings: [binding] });
  const serverData = await readForClient({ scope: server, resource, key: "A" });
  assert.deepEqual(serverValues(serverData), [""]);
  server.dispose();
  const scope = createScope({ scopeKey: "viewer", bindings: [binding] });
  const latest = new Slot<ResourceView<typeof resource>>();
  function List() {
    const view = useResourceView({ scope, resource, key: "A", serverData });
    const { data } = useViewSnapshot({ view });
    useLayoutEffect(() => {
      latest.current = view;
    });
    return data.items.join(",");
  }
  await render(h(List));
  const first = latest.current;
  assert.equal(container.textContent, "");
  assert.ok(first.canLoadMore);
  await act(async () => {
    assert.equal(
      (await first.update({ type: "load-more" })).status,
      "scheduled",
    );
  });
  assert.equal(container.textContent, "item");
  assert.equal(latest.current.canLoadMore, false);
  assert.deepEqual(keys, ["A/first", "A/0"]);
  await render(null);
  scope.dispose();
});

void test("a retained load-more request cannot advance another query", async () => {
  const keys: string[] = [];
  const gate = Promise.withResolvers<void>();
  const hasMore = new Slot<boolean>();
  const scope = createScope({
    scopeKey: "viewer",
    bindings: [
      page.bind({
        maxBatchSize: 1,
        read: async ({ keys: [key] }) => {
          keys.push(key);
          if (key === "B2") {
            await gate.promise;
          }
          return [pageSnapshot(key, "1")];
        },
      }),
    ],
  });
  const current = new Slot<ResourceView<typeof pages>>();
  function List({ query }: { readonly query: string }) {
    const view = useResourceView({ scope, resource: pages, key: query });
    const snapshot = useViewSnapshot({ view });
    useLayoutEffect(() => {
      current.current = view;
      hasMore.current = snapshot.data.hasMore;
    });
    return snapshot.data.items.join(",");
  }
  await render(h(List, { query: "A" }));
  const previous = current.current;
  if (!previous.canLoadMore) {
    throw new Error("No page");
  }
  const old = () => previous.update({ type: "load-more" });
  await render(h(List, { query: "B" }));
  assert.equal(container.textContent, "B1");
  assert.equal((await old()).status, "superseded");
  assert.deepEqual(keys, ["A1", "B1"]);
  const visible = current.current;
  if (!visible.canLoadMore) {
    throw new Error("No page");
  }
  const request = new Slot<ReturnType<typeof visible.update>>();
  await act(async () => {
    request.current = visible.update({ type: "load-more" });
    await tick();
  });
  assert.equal(hasMore.current, true);
  assert.equal(current.current.canLoadMore, false);
  assert.equal(current.current.matchesRequestedKey, true);
  assert.equal(current.current.updateState.status, "preparing");
  await act(async () => {
    gate.resolve();
    assert.equal((await request.current).status, "scheduled");
  });
  assert.equal(hasMore.current, false);
  assert.equal(container.textContent, "B1,B2");
  assert.equal(current.current.matchesRequestedKey, true);
  assert.equal(current.current.canLoadMore, false);
  assert.deepEqual(keys, ["A1", "B1", "B2"]);
  assert.equal(
    (await visible.update({ type: "load-more" })).status,
    "superseded",
  );
  await render(null);
  scope.dispose();
});

for (const repeated of ["cursor", "key"]) {
  void test(`a repeated page ${repeated} fails the append and preserves the visible page`, async () => {
    const keys: string[] = [];
    const loopingPage = defineResource({
      id: "loop.page",
      keySchema: string,
      rawDataSchema: string,
      compareRevisions: compare,
    }).decode((value) => ({ items: [value], nextCursor: "2" }));
    const resource = definePaginatedResource({
      id: "loop",
      keySchema: string,
      page: loopingPage,
      getPageKey: ({ key, cursor }) =>
        key + (repeated === "key" ? "1" : (cursor ?? "1")),
    });
    const scope = createScope({
      scopeKey: "viewer",
      bindings: [
        loopingPage.bind({
          maxBatchSize: 1,
          async read({ keys: [key] }) {
            keys.push(key);
            return [
              createResourceSnapshot({
                resource: loopingPage,
                key,
                revision: "1",
                rawData: key,
              }),
            ];
          },
        }),
      ],
    });
    const latest = new Slot<ResourceView<typeof resource>>();
    function List() {
      const view = useResourceView({ scope, resource, key: "A" });
      const snapshot = useViewSnapshot({ view });
      useLayoutEffect(() => {
        latest.current = view;
      });
      return snapshot.data.items.join(",");
    }
    await render(h(List));
    const current = latest.current;
    assert.ok(current.canLoadMore);
    await act(async () => {
      const result = await current.update({ type: "load-more" });
      assert.equal(result.status, "failed");
    });
    assert.equal(container.textContent, "A1");
    assert.equal(latest.current.updateState.status, "failed");
    assert.equal(latest.current.canLoadMore, true);
    assert.deepEqual(keys, repeated === "cursor" ? ["A1", "A2"] : ["A1"]);
    await render(null);
    scope.dispose();
  });
}

void test("a newer first page can end a refresh while the obsolete second page is hung", async (t) => {
  const stuck = Promise.withResolvers<void>();
  const publishEnd = new Slot<() => void>();
  const calls: string[] = [];
  const scope = createScope({
    scopeKey: "viewer",
    sources: [
      ({ publish }) => {
        publishEnd.current = () => {
          publish(pageSnapshot("A1", "3", "last"));
        };
        return () => {};
      },
    ],
    bindings: [
      page.bind({
        maxBatchSize: 1,
        async read({ keys: [key] }) {
          calls.push(key);
          const revision = calls.length <= 2 ? "1" : "2";
          if (key === "A2" && revision === "2") {
            await stuck.promise;
          }
          return [pageSnapshot(key, revision)];
        },
      }),
    ],
  });
  t.after(() => {
    scope.dispose();
  });
  const latest = new Slot<ResourceView<typeof pages>>();
  function List() {
    const view = useResourceView({ scope, resource: pages, key: "A" });
    const { data } = useViewSnapshot({ view });
    useLayoutEffect(() => {
      latest.current = view;
    });
    return data.items.join(",");
  }
  await render(h(List));
  const first = latest.current;
  assert.ok(first.canLoadMore);
  await act(async () => {
    await first.update({ type: "load-more" });
  });
  assert.equal(container.textContent, "A1,A2");
  const completed: string[] = [];
  await act(async () => {
    void latest.current.update({ type: "refresh" }).then(({ status }) => {
      completed.push(status);
    });
    await tick();
  });
  assert.deepEqual(calls, ["A1", "A2", "A1", "A2"]);
  assert.deepEqual(completed, []);
  // Observe rejection immediately if an earlier assertion forces disposal.
  const independent = Promise.allSettled([
    readForClient({ scope, resource: page, key: "A2" }),
  ]);
  await act(async () => {
    publishEnd.current();
    await tick();
  });
  assert.deepEqual([...completed], ["scheduled"]);
  assert.equal(container.textContent, "last");
  await act(async () => {
    stuck.resolve();
    await tick();
  });
  const [reader] = await independent;
  assert.equal(reader.status, "fulfilled");
  assert.deepEqual(serverValues(reader.value), ["A2"]);
  assert.deepEqual(calls, ["A1", "A2", "A1", "A2"]);
  assert.equal(container.textContent, "last");
  assert.equal(latest.current.canLoadMore, false);
  await render(null);
});
