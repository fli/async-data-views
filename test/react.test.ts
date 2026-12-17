import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as h, useLayoutEffect } from "react";
import { container, hydrate, render, serverHTML } from "./dom.ts";
import {
  defineSchema,
  createResourceSnapshot,
  defineResource,
  defineDerivedResource,
  definePaginatedResource,
  createScope,
  executeCommand,
  type Scope,
  type ServerData,
  type ViewSnapshot,
} from "async-data-views";
import {
  useResourceView,
  useViewSnapshot,
  ViewBoundary,
  type ResourceView,
  type ViewUpdateResult,
} from "async-data-views/react";
import { readForClient } from "async-data-views/next";
import {
  compare,
  number,
  string,
  tick,
  required,
  record,
  Slot,
} from "./fixtures.ts";
import { label, bindLabel, labelSnapshot } from "./label.ts";
import { score, scoreSnapshot, change, useScore } from "./score.ts";

function Content({ view }: { readonly view: ResourceView<typeof label> }) {
  return useViewSnapshot({ view }).data;
}

void test("requested and selected diverge, failed and superseded replacements preserve the last selection", async () => {
  const calls: PromiseWithResolvers<string>[] = [];
  const scope = createScope({
    scopeKey: "viewer",
    bindings: [
      bindLabel(async () => {
        const gate = Promise.withResolvers<string>();
        calls.push(gate);
        return gate.promise;
      }),
    ],
  });
  const latest = new Slot<ResourceView<typeof label>>();
  function Screen({ id }: { readonly id: string }) {
    const selectedView = useResourceView({ scope, resource: label, key: id });
    useLayoutEffect(() => {
      latest.current = selectedView;
    });
    return h("p", null, useViewSnapshot({ view: selectedView }).data);
  }
  await render(h(Screen, { id: "A" }));
  assert.equal(container.textContent, "initial");
  assert.equal(calls.length, 1);
  await act(async () => {
    required(calls[0]).resolve("A1");
  });
  assert.equal(container.textContent, "A1");
  await render(h(Screen, { id: "B" }));
  assert.equal(container.textContent, "A1");
  assert.equal(latest.current.matchesRequestedKey, false);
  await render(h(Screen, { id: "C" }));
  await act(async () => {
    required(calls[1]).resolve("B1");
  });
  assert.equal(container.textContent, "A1");
  await act(async () => {
    required(calls[2]).reject(new Error("C offline"));
  });
  assert.equal(latest.current.updateState.status, "failed");
  assert.equal(container.textContent, "A1");
  let retry: Promise<ViewUpdateResult> | undefined;
  await act(async () => {
    retry = latest.current.update({ type: "refresh" });
    await tick();
  });
  await act(async () => {
    required(calls[3]).resolve("C2");
    assert.equal((await required(retry)).status, "scheduled");
  });
  assert.equal(container.textContent, "C2");
});

const workspace = defineDerivedResource({
  id: "course.workspace",
  keySchema: string,
  dependencies: { score },
  getKeys: (key) => ({ score: key }),
}).select(({ score: value }) => ({ outline: value }));

async function loadWorkspace(revision: number) {
  const server = createScope({
    scopeKey: "viewer",
    bindings: [
      score.bind({
        maxBatchSize: 1,
        async read({ keys: [key] }) {
          return [scoreSnapshot(key, revision)];
        },
      }),
    ],
  });
  const transfer = await readForClient({
    scope: server,
    resource: workspace,
    key: "x",
  });
  server.dispose();
  return transfer;
}
void test("JSON server data follows later revisions and command responses without a browser read", async () => {
  let reads = 0;
  const scope = createScope({
    scopeKey: "viewer",
    bindings: [
      score.bind({
        maxBatchSize: 1,
        async read() {
          reads++;
          throw new Error("Unexpected browser read");
        },
      }),
      change.bind({
        async execute({ payload }) {
          return {
            status: "committed",
            output: payload.value,
            snapshots: [scoreSnapshot(payload.key, 3)],
          };
        },
      }),
    ],
  });
  const view = new Slot<ResourceView<typeof workspace>>();
  const target = new Slot<ViewSnapshot<typeof score>>();
  function Editor() {
    const { snapshot } = useScore(scope, "x");
    useLayoutEffect(() => {
      target.current = snapshot;
    });
    return null;
  }
  function Screen({
    serverData,
  }: {
    readonly serverData: ServerData<typeof workspace>;
  }) {
    const current = useResourceView({
      scope,
      resource: workspace,
      key: "x",
      serverData,
    });
    const snapshot = useViewSnapshot({ view: current });
    useLayoutEffect(() => {
      view.current = current;
    });
    return h("p", null, snapshot.data.outline);
  }
  const first = await loadWorkspace(1);
  const decoded: unknown = JSON.parse(JSON.stringify(first));
  assert.deepStrictEqual(decoded, first);
  function App({
    serverData,
    edit,
  }: {
    readonly serverData: ServerData<typeof workspace>;
    readonly edit: boolean;
  }) {
    return h("div", null, h(Screen, { serverData }), edit && h(Editor));
  }
  await render(h(App, { serverData: decoded, edit: false }));
  assert.equal(container.textContent, "1");
  await render(h(App, { serverData: decoded, edit: true }));
  await act(async () => {
    const operation = executeCommand({
      command: change,
      target: target.current,
      input: 3,
    });
    const result = await view.current.update({
      type: "wait-for-data",
      after: operation,
    });
    assert.ok(["scheduled", "current"].includes(result.status));
    assert.equal((await operation).status, "committed");
  });
  assert.equal(container.textContent, "3");
  await render(h(App, { serverData: await loadWorkspace(4), edit: true }));
  assert.equal(container.textContent, "4");
  await render(h(App, { serverData: first, edit: true }));
  assert.equal(container.textContent, "4");
  assert.equal(reads, 0);
});
const page = defineResource({
  id: "asset.page",
  keySchema: defineSchema({
    parse(value: unknown) {
      const input = record(value);
      return {
        query: string.parse(input["query"]),
        cursor: input["cursor"] === null ? null : number.parse(input["cursor"]),
      };
    },
  }),
  rawDataSchema: defineSchema({
    parse(value: unknown) {
      const row = record(value);
      const assets = row["assets"];
      assert.ok(Array.isArray(assets));
      return {
        assets: assets.map((item: unknown) => string.parse(item)),
        next: row["next"] === null ? null : number.parse(row["next"]),
      };
    },
  }),
  compareRevisions: compare,
}).decode(({ assets, next }) => ({ items: assets, nextCursor: next }));
const library = definePaginatedResource({
  id: "asset.library",
  keySchema: string,
  page,
  getPageKey: ({ key, cursor }) => ({
    query: key,
    cursor,
  }),
});

void test("asset windows retain pages on append failure, reject stale continuations and rebuild invalidated membership", async () => {
  let fail = true,
    revision = 1;
  const calls: [string, number | null][] = [];
  const scope = createScope({
    scopeKey: "viewer",
    bindings: [
      page.bind({
        maxBatchSize: 1,
        async read({ keys: [key] }) {
          const { query, cursor } = key;
          calls.push([query, cursor]);
          if (cursor !== null && fail) {
            throw new Error("append failed");
          }
          return [
            createResourceSnapshot({
              resource: page,
              key,
              revision: String(revision),
              rawData: {
                assets: [query + (cursor ?? 0)],
                next: cursor === null ? revision : null,
              },
            }),
          ];
        },
      }),
    ],
  });
  const view = new Slot<ResourceView<typeof library>>();
  function Library({ query }: { readonly query: string }) {
    const selectedView = useResourceView({
      scope,
      resource: library,
      key: query,
    });
    useLayoutEffect(() => {
      view.current = selectedView;
    });
    return h(
      "p",
      null,
      useViewSnapshot({ view: selectedView }).data.items.join(","),
    );
  }
  await render(h(Library, { query: "image" }));
  assert.equal(container.textContent, "image0");
  const stale = view.current;
  assert.ok(stale.canLoadMore);
  const loadMore = () => stale.update({ type: "load-more" });
  await act(async () => {
    assert.equal((await loadMore()).status, "failed");
  });
  assert.equal(container.textContent, "image0");
  fail = false;
  assert.equal((await loadMore()).status, "superseded");
  await act(async () => {
    const retry = view.current;
    assert.ok(retry.canLoadMore);
    assert.equal(
      (await retry.update({ type: "load-more" })).status,
      "scheduled",
    );
  });
  assert.equal(container.textContent, "image0,image1");
  assert.equal(view.current.canLoadMore, false);
  revision = 2;
  await act(async () => {
    await view.current.update({ type: "refresh" });
    await tick();
  });
  assert.equal(container.textContent, "image0,image2");
  await render(h(Library, { query: "video" }));
  assert.equal(container.textContent, "video0");
  assert.equal((await loadMore()).status, "superseded");
  assert.equal(calls.filter(([q, c]) => q === "image" && c === null).length, 2);
});

void test("initial read errors can retry through the view boundary", async () => {
  let attempts = 0;
  const scope = createScope({
    scopeKey: "viewer",
    bindings: [
      bindLabel(async () => {
        if (++attempts === 1) {
          throw new Error("first");
        }
        return "recovered";
      }),
    ],
  });
  const retry = new Slot<() => Promise<unknown>>();
  function Failure(props: {
    readonly view: ResourceView<typeof label>;
    readonly error: unknown;
  }) {
    useLayoutEffect(() => {
      retry.current = () => props.view.update({ type: "refresh" });
    });
    assert.ok(props.error instanceof Error);
    return props.error.message;
  }

  function Owner() {
    const view = useResourceView({ scope, resource: label, key: "a" });
    return h(
      ViewBoundary<typeof label>,
      { view, pending: "loading", failed: Failure },
      h(Content, { view }),
    );
  }
  await render(h(Owner), () => {});
  assert.equal(container.textContent, "first");
  await act(async () => {
    await retry.current();
  });
  assert.equal(container.textContent, "recovered");
});

void test("a committed move can fail to refresh its original editor without turning into a rejected move", async () => {
  let reads = 0;
  const gate = Promise.withResolvers<void>();
  const scope = createScope({
    scopeKey: "viewer",
    bindings: [
      score.bind({
        maxBatchSize: 1,
        async read({ keys: [key] }) {
          if (++reads > 1) {
            throw new Error("read unavailable");
          }
          return [scoreSnapshot(key, 1)];
        },
      }),
      change.bind({
        async execute({ payload }) {
          assert.equal(payload.previous, 1);
          assert.equal(payload.key, "x");
          await gate.promise;
          return { status: "committed", output: 2, snapshots: [] };
        },
      }),
    ],
  });
  const editor = new Slot<ReturnType<typeof useScore>>();
  function Editor() {
    const current = useScore(scope, "x");
    useLayoutEffect(() => {
      editor.current = current;
    });
    return current.snapshot.data;
  }
  await render(h(Editor));
  await act(async () => {
    const operation = executeCommand({
      command: change,
      target: editor.current.snapshot,
      input: 2,
    });
    const join = editor.current.view.update({
      type: "wait-for-data",
      after: operation,
    });
    gate.resolve();
    assert.equal((await join).status, "failed");
    assert.equal((await operation).status, "committed");
  });
  assert.equal(container.textContent, "1");
  assert.equal(editor.current.view.updateState.status, "failed");
});

function InitialLabel({
  scope,
  serverData,
}: {
  readonly scope: Scope;
  readonly serverData: ServerData<typeof label>;
}) {
  const view = useResourceView({
    scope,
    resource: label,
    key: "x",
    serverData,
  });
  return h("span", null, useViewSnapshot({ view }).data);
}
void test("server-rendered content hydrates from transferred observations without a browser fetch", async () => {
  const server = createScope({
    scopeKey: "team",
    bindings: [
      label.bind({
        maxBatchSize: 1,
        async read() {
          return [labelSnapshot("x", 7, "from the server")];
        },
      }),
    ],
  });
  const transfer = await readForClient({
    scope: server,
    resource: label,
    key: "x",
  });
  container.innerHTML = await serverHTML(
    h(InitialLabel, { scope: server, serverData: transfer }),
  );
  const initial = container.firstElementChild;
  let browserReads = 0;
  const client = createScope({
    scopeKey: "team",
    bindings: [
      label.bind({
        maxBatchSize: 1,
        async read() {
          browserReads++;
          throw new Error("unexpected fetch");
        },
      }),
    ],
  });
  const errors = await hydrate(
    h(InitialLabel, { scope: client, serverData: structuredClone(transfer) }),
  );
  assert.equal(container.firstElementChild, initial);
  assert.equal(container.textContent, "from the server");
  assert.equal(browserReads, 0);
  assert.deepEqual(errors, []);
  server.dispose();
});

void test("unmount settles an owner's pending refresh while another owner can finish the shared read", async () => {
  const gate = Promise.withResolvers<string>();
  let reads = 0;
  const view = new Slot<ResourceView<typeof label>>();
  const scope = createScope({
    scopeKey: "viewer",
    bindings: [bindLabel(async () => (++reads === 1 ? "first" : gate.promise))],
  });
  function Screen() {
    const selectedView = useResourceView({ scope, resource: label, key: "x" });
    useLayoutEffect(() => {
      view.current = selectedView;
    });
    return useViewSnapshot({ view: selectedView }).data;
  }
  await render(h(Screen));
  const refresh = Promise.withResolvers<ViewUpdateResult>();
  await act(async () => {
    refresh.resolve(view.current.update({ type: "refresh" }));
    await tick();
  });
  await render(null);
  assert.deepEqual(await refresh.promise, { status: "superseded" });
  gate.resolve("second");
  await render(h(Screen));
  assert.equal(container.textContent, "second");
  assert.equal(reads, 2);
});
