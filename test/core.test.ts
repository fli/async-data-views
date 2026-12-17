import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as h, Suspense, useLayoutEffect } from "react";
import {
  defineSchema,
  createResourceSnapshot,
  createScope,
  defineCommand,
  defineDerivedResource,
  defineResource,
  executeCommand,
  recoverOperation,
  ScopeUnavailableError,
  type Scope,
} from "async-data-views";
import { readForClient } from "async-data-views/next";
import {
  useResourceView,
  useViewSnapshot,
  type ResourceView,
} from "async-data-views/react";
import { container, render } from "./dom.ts";
import {
  compare,
  number,
  required,
  serverValues,
  Slot,
  string,
  tick,
} from "./fixtures.ts";
import {
  change,
  evictScores,
  readScore,
  score,
  scoreSnapshot,
  scoreSource,
  useScore,
} from "./score.ts";

void test("overlapping subscribers share work, release independently and follow the final refresh", async () => {
  const requests: PromiseWithResolvers<number>[] = [];
  let closed = 0;
  const scope = createScope({
    scopeKey: "viewer",
    sources: [
      () => () => {
        closed++;
      },
    ],
    bindings: [
      score.bind({
        maxBatchSize: 1,
        async read({ keys: [key] }) {
          const request = Promise.withResolvers<number>();
          requests.push(request);
          return [scoreSnapshot(key, await request.promise)];
        },
      }),
    ],
  });
  const latest = new Slot<ResourceView<typeof score>>();
  const commits: string[] = [];
  function Row({
    view,
    id,
  }: {
    readonly view: ResourceView<typeof score>;
    readonly id: string;
  }) {
    const snapshot = useViewSnapshot({ view });
    useLayoutEffect(() => {
      commits.push(id + String(snapshot.data));
    }, [snapshot, id]);
    return snapshot.data;
  }
  function Subscriber({ id }: { readonly id: string }) {
    const view = useResourceView({ scope, resource: score, key: "x" });
    useLayoutEffect(() => {
      latest.current = view;
    });
    return h(Suspense, { fallback: "pending" }, h(Row, { view, id }));
  }
  function App({ both }: { readonly both: boolean }) {
    return h(
      "div",
      null,
      both && h(Subscriber, { id: "A" }),
      h(Subscriber, { id: "B" }),
    );
  }
  await render(h(App, { both: true }));
  assert.equal(requests.length, 1);
  await render(h(App, { both: false }));
  await act(async () => {
    void latest.current.update({ type: "refresh" });
    required(requests[0]).resolve(1);
    await tick();
  });
  assert.equal(requests.length, 2);
  assert.equal(container.textContent, "pending");
  await act(async () => {
    required(requests[1]).resolve(2);
  });
  assert.deepEqual([...new Set(commits)], ["B2"]);
  await render(null);
  scope.dispose();
  scope.dispose();
  assert.equal(closed, 1);
});

void test("a conflict snapshot beats an older in-flight read and refreshes a derived view", async () => {
  const deferred = Promise.withResolvers<number>();
  const source = scoreSource();
  const pair = defineDerivedResource({
    id: "pair",
    keySchema: string,
    dependencies: { score },
    getKeys: (key) => ({ score: key }),
  }).select(({ score: value }) => ({ score: value }));
  const submit = defineCommand({
    id: "submit",
    target: "scope",
    inputSchema: string,
    outputSchema: number,
  }).prepare(({ input }) => input);
  const scope = createScope({
    scopeKey: "viewer",
    sources: [source.connect],
    bindings: [
      score.bind({
        maxBatchSize: 1,
        async read({ keys: [key] }) {
          return [scoreSnapshot(key, 2, await deferred.promise)];
        },
      }),
      submit.bind({
        async execute({ payload }) {
          return {
            status: "rejected",
            reason: "conflict",
            snapshots: [scoreSnapshot(payload, 4, 91)],
          };
        },
      }),
    ],
  });
  function Screen() {
    const view = useResourceView({ scope, resource: pair, key: "course" });
    return useViewSnapshot({ view }).data.score;
  }
  await render(h(Screen));
  await act(async () => {
    const response = await executeCommand({
      command: submit,
      target: scope,
      input: "course",
    });
    assert.equal(response.status, "rejected");
    assert.equal(response.reason, "conflict");
  });
  assert.equal(container.textContent, "91");
  await act(async () => {
    deferred.resolve(45);
    await tick();
    source.publish("course", 1, 7);
  });
  assert.equal(container.textContent, "91");
  assert.throws(() => {
    source.publish("course", 4, 12);
  }, /equal revision/u);
  const transfer = await readForClient({
    scope,
    resource: pair,
    key: "course",
  });
  assert.deepEqual(serverValues(transfer), [91]);
});

void test("recovery preserves the original operation and a known commit with unusable output", async () => {
  const issued: string[][] = [];
  const duplicate = defineCommand({
    id: "duplicate",
    target: "scope",
    inputSchema: string,
    outputSchema: defineSchema({
      parse(value: unknown) {
        const result = number.parse(value);
        if (result < 0) {
          throw new RangeError();
        }
        return result;
      },
    }),
  }).prepare(({ input }) => input);
  const scope = createScope({
    scopeKey: "viewer",
    bindings: [
      duplicate.bind({
        async execute({ payload, operationId }) {
          issued.push([payload, operationId]);
          throw new Error("Connection lost");
        },
        async recover({ payload, operationId }) {
          issued.push([payload, operationId]);
          return { status: "committed", output: -1, snapshots: [] };
        },
      }),
    ],
  });
  const operation = executeCommand({
    command: duplicate,
    target: scope,
    input: "duplicate-lesson",
  });
  const result = await operation;
  assert.equal(result.status, "unknown");
  const recoveryToken = required(result.recoveryToken);
  const recovery = recoverOperation({ recoveryToken });
  assert.equal(recovery, recoverOperation({ recoveryToken }));
  assert.equal((await recovery).status, "committed-with-unusable-response");
  assert.deepEqual(issued, [
    ["duplicate-lesson", result.operationId],
    ["duplicate-lesson", result.operationId],
  ]);
  assert.equal((await operation).status, "unknown");
  assert.equal(recoverOperation({ recoveryToken }), recovery);
  scope.dispose();
  assert.deepEqual(await recoverOperation({ recoveryToken }), {
    status: "not-started",
    reason: "closed",
  });
});

void test("source setup unwinds on failure and operation effects survive unmount", async () => {
  let stopped = 0;
  assert.throws(
    () =>
      createScope({
        scopeKey: "tenant",
        bindings: [],
        sources: [
          ({ scopeKey }) => {
            assert.equal(scopeKey, "tenant");
            return () => {
              stopped++;
            };
          },
          () => {
            throw new Error("failed source");
          },
        ],
      }),
    /failed source/u,
  );
  assert.equal(stopped, 1);
  let revision = 1;
  const gate = Promise.withResolvers<void>();
  const scope = createScope({
    scopeKey: "tenant",
    bindings: [
      score.bind({
        maxBatchSize: 1,
        async read({ keys: [key] }) {
          return [scoreSnapshot(key, revision)];
        },
      }),
      change.bind({
        async execute() {
          await gate.promise;
          return { status: "committed", output: ++revision, snapshots: [] };
        },
      }),
    ],
  });
  const latest = new Slot<ReturnType<typeof useScore>>();
  function Screen() {
    const editor = useScore(scope, "a");
    useLayoutEffect(() => {
      latest.current = editor;
    });
    return editor.snapshot.data;
  }
  await render(h(Screen));
  const operation = executeCommand({
    command: change,
    target: latest.current.snapshot,
    input: 2,
  });
  await render(null);
  gate.resolve();
  assert.equal((await operation).status, "committed");
  assert.deepEqual(serverValues(await readScore(scope, "a")), [2]);
  scope.dispose();
});

void test("a derived read drops retired dependencies and conflicting definitions fail", async () => {
  let name = "old";
  let evaluations = 0;
  const source = scoreSource();
  const derived = defineDerivedResource({
    id: "derived",
    keySchema: string,
    dependencies: { score },
    getKeys: () => ({ score: name }),
  }).select(({ score: value }) => {
    evaluations++;
    return value;
  });
  const scope = createScope({
    scopeKey: "viewer",
    sources: [source.connect],
    bindings: [
      score.bind({
        maxBatchSize: 1,
        async read({ keys: [key] }) {
          return [scoreSnapshot(key, 1)];
        },
      }),
    ],
  });
  const read = () => readForClient({ scope, resource: derived, key: "root" });
  await read();
  name = "new";
  source.publish("old", 2);
  await read();
  source.publish("old", 3);
  await read();
  assert.equal(evaluations, 2);
  const conflicting = defineDerivedResource({
    id: "derived",
    keySchema: string,
    dependencies: { derived },
    getKeys: (key) => ({ derived: key }),
  }).select(({ derived: value }) => value);
  await assert.rejects(
    readForClient({ scope, resource: conflicting, key: "root" }),
    /Conflicting/u,
  );
  scope.dispose();
});

void test("parallel readers share batches, accept reordered replies and preserve scope isolation", async () => {
  const calls: string[][] = [];
  const version = defineResource({
    id: "asset.version",
    keySchema: string,
    rawDataSchema: string,
    compareRevisions: compare,
  }).decode((value) => value);
  const binding = version.bind({
    maxBatchSize: 2,
    async read({ keys, scopeKey }) {
      calls.push([scopeKey, ...keys]);
      return keys.toReversed().map((key) =>
        createResourceSnapshot({
          resource: version,
          key,
          revision: "1",
          rawData: scopeKey + "/" + key,
        }),
      );
    },
  });
  const a = createScope({ scopeKey: "a", bindings: [binding] });
  const b = createScope({ scopeKey: "b", bindings: [binding] });
  const read = async (scope: Scope, key: string) =>
    serverValues(await readForClient({ scope, resource: version, key }));
  const values = await Promise.all([
    read(a, "cat"),
    read(a, "dog"),
    read(a, "cat"),
    read(a, "bird"),
    read(b, "cat"),
  ]);
  assert.deepEqual(calls, [
    ["a", "cat", "dog"],
    ["a", "bird"],
    ["b", "cat"],
  ]);
  assert.deepEqual(values.flat(), [
    "a/cat",
    "a/dog",
    "a/cat",
    "a/bird",
    "b/cat",
  ]);
  a.dispose();
  b.dispose();
});

void test("foreign, duplicate and missing batch rows fail every affected read", async () => {
  await Promise.all(
    [["x", "foreign"], ["x", "x"], ["x"]].map(async (rows) => {
      const scope = createScope({
        scopeKey: "test",
        bindings: [
          score.bind({
            maxBatchSize: 2,
            async read() {
              return rows.map((key) => scoreSnapshot(key, 1));
            },
          }),
        ],
      });
      const results = await Promise.allSettled(
        ["x", "y"].map((key) => readScore(scope, key)),
      );
      assert.deepEqual(
        results.map((result) => result.status),
        ["rejected", "rejected"],
      );
      scope.dispose();
    }),
  );
});

void test("revision floors survive stale server responses and cache eviction", async () => {
  const source = scoreSource();
  const scope = createScope({
    scopeKey: "viewer",
    sources: [source.connect],
    bindings: [
      score.bind({
        maxBatchSize: 40,
        async read({ keys }) {
          return keys.map((key) => scoreSnapshot(key, 1));
        },
      }),
    ],
  });
  const pair = defineDerivedResource({
    id: "pair",
    keySchema: string,
    dependencies: { first: score, second: score },
    getKeys: (key) => ({ first: key, second: key + "!" }),
  }).select(({ first, second }) => [first, second]);
  const read = () => readForClient({ scope, resource: pair, key: "x" });
  await read();
  source.publish("x", 3);
  source.publish("x", 2);
  assert.deepEqual(serverValues(await read()), [3, 1]);
  await tick();
  await evictScores(scope);
  await evictScores(scope);
  await assert.rejects(
    readScore(scope, "x"),
    /older than the accepted revision/u,
  );
  source.publish("x", 4);
  assert.deepEqual(serverValues(await readScore(scope, "x")), [4]);
  scope.dispose();
});

void test("scope loss releases a hung read and prevents further reads", async () => {
  const pending = Promise.withResolvers<never>();
  const active = new Slot<AbortSignal>();
  const scope = createScope({
    scopeKey: "viewer",
    bindings: [
      score.bind({
        maxBatchSize: 1,
        async read({ keys: [key], signal }) {
          if (key === "pending") {
            active.current = signal;
            return pending.promise;
          }
          throw new ScopeUnavailableError("Session expired");
        },
      }),
    ],
  });
  const read = readScore(scope, "pending");
  await tick();
  await Promise.all([
    assert.rejects(read, ScopeUnavailableError),
    assert.rejects(readScore(scope, "private"), ScopeUnavailableError),
  ]);
  assert.equal(active.current.aborted, true);
  await assert.rejects(readScore(scope, "private"), ScopeUnavailableError);
});

void test("resource snapshots detach and freeze raw, decoded and derived values", async () => {
  const raw = { nested: [1] };
  const decoded = { nested: [2] };
  const leaf = defineResource({
    id: "leaf",
    keySchema: string,
    rawDataSchema: defineSchema({
      parse() {
        return raw;
      },
    }),
    compareRevisions: compare,
  }).decode(() => decoded);
  const derived = defineDerivedResource({
    id: "derived",
    keySchema: string,
    dependencies: { leaf },
    getKeys: (key) => ({ leaf: key }),
  }).select(({ leaf: item }) => ({ item }));
  const row = createResourceSnapshot({
    resource: leaf,
    key: "x",
    revision: "1",
    rawData: raw,
  });
  raw.nested.push(4);
  const scope = createScope({
    scopeKey: "viewer",
    bindings: [
      leaf.bind({
        maxBatchSize: 1,
        async read() {
          return [row];
        },
      }),
    ],
  });
  const data = new Slot<{
    readonly item: { readonly nested: readonly number[] };
  }>();
  function Screen() {
    const view = useResourceView({ scope, resource: derived, key: "x" });
    const snapshot = useViewSnapshot({ view });
    useLayoutEffect(() => {
      data.current = snapshot.data;
    });
    return null;
  }
  await render(h(Screen));
  decoded.nested.push(3);
  assert.deepEqual(data.current, { item: { nested: [2] } });
  assert.deepEqual(
    serverValues(await readForClient({ scope, resource: leaf, key: "x" })),
    [{ nested: [1] }],
  );
  assert.ok(Object.isFrozen(data.current));
  assert.ok(Object.isFrozen(data.current.item.nested));
  assert.throws(
    () => Reflect.apply(Array.prototype.push, data.current.item.nested, [3]),
    TypeError,
  );
});
