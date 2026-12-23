import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as h, useLayoutEffect } from "react";
import {
  createScope,
  defineDerivedResource,
  executeCommand,
  recoverOperation,
  type CommandResponse,
  type Scope,
} from "async-data-views";
import { readForClient } from "async-data-views/next";
import { container, render } from "./dom.ts";
import { serverValues, Slot, string, tick } from "./fixtures.ts";
import {
  change,
  evictScores,
  readScore,
  score,
  scoreSnapshot,
  scoreSource,
  useScore,
} from "./score.ts";

async function mount(scope: Scope, initialKey = "A") {
  const editor = new Slot<ReturnType<typeof useScore>>();
  function Screen({ id }: { readonly id: string }) {
    const current = useScore(scope, id);
    useLayoutEffect(() => {
      editor.current = current;
    });
    return current.snapshot.data;
  }
  const show = (id: string) => render(h(Screen, { id }));
  await show(initialKey);
  return {
    get current() {
      return editor.current;
    },
    show,
    save: (value: number) =>
      executeCommand({
        command: change,
        target: editor.current.snapshot,
        input: value,
      }),
  };
}

for (const version of [2, 3]) {
  void test(`live revision ${version} covers a command response at revision 2 without refetching`, async () => {
    const response = Promise.withResolvers<CommandResponse<number>>();
    const source = scoreSource();
    let reads = 0;
    const scope = createScope({
      scopeKey: "viewer",
      sources: [source.connect],
      bindings: [
        score.bind({
          maxBatchSize: 1,
          async read({ keys: [key] }) {
            if (++reads !== 1) {
              throw new Error("offline");
            }
            return [scoreSnapshot(key, 1)];
          },
        }),
        change.bind({ execute: () => response.promise }),
      ],
    });
    const editor = await mount(scope);
    const operation = editor.save(2);
    const join = editor.current.view.update({
      type: "wait-for-data",
      after: operation,
    });
    await act(async () => {
      source.publish("A", version);
      await tick();
    });
    assert.equal(container.textContent, String(version));
    const before = editor.current.snapshot;
    await act(async () => {
      response.resolve({
        status: "committed",
        output: 2,
        snapshots: [scoreSnapshot("A", 2)],
      });
      assert.deepEqual(await join, { status: "current" });
    });
    const result = await operation;
    assert.equal(result.status, "committed");
    assert.equal(result.confirmedTarget?.data, version === 2 ? 2 : undefined);
    assert.equal(reads, 1);
    assert.equal(editor.current.view.updateState.status, "idle");
    assert.equal(editor.current.snapshot, before);
    assert.equal(container.textContent, String(version));
  });
}

void test("an older command response cannot lower the revision required after eviction", async () => {
  const source = scoreSource();
  const blocked = Promise.withResolvers<never>();
  const scope = createScope({
    scopeKey: "viewer",
    sources: [source.connect],
    bindings: [
      score.bind({
        maxBatchSize: 1,
        async read({ keys: [key] }) {
          return key === "B" ? blocked.promise : [scoreSnapshot(key, 2)];
        },
      }),
      change.bind({
        async execute() {
          return {
            status: "committed",
            output: 2,
            snapshots: [scoreSnapshot("A", 2)],
          };
        },
      }),
    ],
  });
  const editor = await mount(scope);
  await editor.show("B");
  assert.equal(editor.current.view.matchesRequestedKey, false);
  source.publish("A", 3);
  await tick();
  await evictScores(scope);
  const result = await editor.save(2);
  assert.equal(result.status, "committed");
  assert.equal(result.confirmedTarget, null);
  await assert.rejects(
    readScore(scope, "A"),
    /older than the accepted revision/u,
  );
  assert.equal(container.textContent, "2");
  source.publish("A", 3);
  await editor.show("A");
  assert.equal(container.textContent, "3");
  await render(null);
  scope.dispose();
});

void test("a snapshot covers one shared leaf while the command target refreshes", async () => {
  const calls: string[] = [];
  let version = 1;
  let evaluations = 0;
  const total = defineDerivedResource({
    id: "total",
    keySchema: string,
    dependencies: { left: score, right: score },
    getKeys: () => ({ left: "A", right: "B" }),
  }).select(({ left, right }) => {
    evaluations++;
    return left + right;
  });
  const scope = createScope({
    scopeKey: "viewer",
    bindings: [
      score.bind({
        maxBatchSize: 1,
        async read({ keys: [key] }) {
          calls.push(key);
          return [scoreSnapshot(key, version)];
        },
      }),
      change.bind({
        async execute() {
          version++;
          return {
            status: "committed",
            output: version,
            snapshots: [scoreSnapshot("A", 1)],
          };
        },
      }),
    ],
  });
  const sum = () => readForClient({ scope, resource: total, key: "pair" });
  await sum();
  const editor = await mount(scope, "B");
  await act(async () => {
    await editor.save(2);
  });
  assert.deepEqual(serverValues(await sum()), [1, 2]);
  assert.deepEqual(calls, ["A", "B", "B"]);
  assert.equal(evaluations, 2);
});

void test("a malformed response cannot partially install snapshots or hide a commit", async () => {
  let revision = 1;
  const reads: string[] = [];
  const scope = createScope({
    scopeKey: "viewer",
    bindings: [
      score.bind({
        maxBatchSize: 1,
        async read({ keys: [key] }) {
          reads.push(key);
          return [scoreSnapshot(key, revision)];
        },
      }),
      change.bind({
        async execute() {
          revision = 2;
          const malformed = 1.5;
          return {
            status: "committed",
            output: 2,
            snapshots: [
              scoreSnapshot("B", 9),
              scoreSnapshot("A", 2, malformed),
            ],
          };
        },
      }),
    ],
  });
  const editor = await mount(scope);
  await readScore(scope, "B");
  await act(async () => {
    const result = await editor.save(2);
    assert.equal(result.status, "committed-with-unusable-response");
  });
  assert.deepEqual(serverValues(await readScore(scope, "B")), [1]);
  assert.deepEqual(serverValues(await readScore(scope, "A")), [2]);
  assert.deepEqual(reads, ["A", "B", "A"]);
});

void test("a complete snapshot leaves an unknown operation recoverable under its original ID", async () => {
  const ids: string[] = [];
  let reads = 0;
  const scope = createScope({
    scopeKey: "viewer",
    bindings: [
      score.bind({
        maxBatchSize: 1,
        async read({ keys: [key] }) {
          reads++;
          return [scoreSnapshot(key, 1)];
        },
      }),
      change.bind({
        async execute({ operationId }) {
          ids.push(operationId);
          return {
            status: "unknown",
            reason: "lost receipt",
            snapshots: [scoreSnapshot("A", 2)],
          };
        },
        async recover({ operationId }) {
          ids.push(operationId);
          return {
            status: "committed",
            output: 2,
            snapshots: [scoreSnapshot("A", 2)],
          };
        },
      }),
    ],
  });
  const editor = await mount(scope);
  await act(async () => {
    const result = await editor.save(2);
    assert.equal(result.status, "unknown");
    assert.ok(result.recoveryToken);
    assert.deepEqual(serverValues(await readScore(scope, "A")), [2]);
    const recovered = await recoverOperation({
      recoveryToken: result.recoveryToken,
    });
    assert.equal(recovered.status, "committed");
    assert.deepEqual(ids, [result.operationId, result.operationId]);
  });
  assert.equal(container.textContent, "2");
  assert.equal(reads, 1);
});

void test("an equal command snapshot cannot erase a pending independent refresh", async () => {
  let reads = 0;
  const blocked = Promise.withResolvers<void>();
  const scope = createScope({
    scopeKey: "viewer",
    bindings: [
      score.bind({
        maxBatchSize: 1,
        async read({ keys: [key] }) {
          if (++reads > 1) {
            await blocked.promise;
          }
          return [scoreSnapshot(key, reads)];
        },
      }),
      change.bind({
        async execute() {
          return {
            status: "committed",
            output: 1,
            snapshots: [scoreSnapshot("A", 1)],
          };
        },
      }),
    ],
  });
  const editor = await mount(scope);
  await act(async () => {
    const refreshing = editor.current.view.update({ type: "refresh" });
    await tick();
    const result = await editor.save(1);
    assert.equal(result.status, "committed");
    assert.equal(result.confirmedTarget, null);
    blocked.resolve();
    await refreshing;
  });
  assert.equal(container.textContent, "2");
  assert.equal(reads, 2);
});

void test("conflicting rows at the same revision cannot change the floor or evict a warm read", async () => {
  const reads: string[] = [];
  const scope = createScope({
    scopeKey: "viewer",
    bindings: [
      score.bind({
        maxBatchSize: 1,
        async read({ keys: [key] }) {
          reads.push(key);
          return [scoreSnapshot(key, 1)];
        },
      }),
      change.bind({
        async execute() {
          return {
            status: "committed",
            output: 2,
            snapshots: [scoreSnapshot("A", 2), scoreSnapshot("A", 2, 3)],
          };
        },
      }),
    ],
  });
  await readScore(scope, "B");
  const editor = await mount(scope);
  await act(async () => {
    const result = await editor.save(2);
    assert.equal(result.status, "committed-with-unusable-response");
    assert.match(String(result.reason), /equal revision/u);
  });
  assert.deepEqual(serverValues(await readScore(scope, "B")), [1]);
  assert.deepEqual(serverValues(await readScore(scope, "A")), [1]);
  assert.deepEqual(reads, ["B", "A", "A"]);
});

for (const malformed of [false, true]) {
  void test(
    "a commit with " +
      (malformed ? "malformed" : "missing") +
      " target data retires an already pending refresh",
    async (t) => {
      const hung = Promise.withResolvers<void>();
      const attempts: AbortSignal[] = [];
      const source = scoreSource();
      const scope = createScope({
        scopeKey: "viewer",
        sources: [source.connect],
        bindings: [
          score.bind({
            maxBatchSize: 1,
            async read({ keys: [key], signal }) {
              attempts.push(signal);
              if (attempts.length === 2) {
                // Abort listeners run synchronously and can bring newer evidence.
                signal.addEventListener("abort", () => {
                  source.publish("B", 3);
                });
                await hung.promise;
                return [scoreSnapshot(key, 99)];
              }
              return [scoreSnapshot(key, attempts.length)];
            },
          }),
          change.bind({
            async execute() {
              return {
                status: "committed",
                output: 2,
                snapshots: malformed
                  ? [scoreSnapshot("A", 2, 1.5)]
                  : [scoreSnapshot("B", 2)],
              };
            },
          }),
        ],
      });
      t.after(() => {
        scope.dispose();
      });
      const editor = await mount(scope);
      await act(async () => {
        void editor.current.view.update({ type: "refresh" });
        await tick();
      });
      assert.equal(attempts.length, 2);
      await act(async () => {
        const result = await editor.save(2);
        assert.equal(
          result.status,
          malformed ? "committed-with-unusable-response" : "committed",
        );
        await tick();
      });
      assert.equal(attempts[1]?.aborted, true);
      assert.equal(attempts.length, 3);
      assert.equal(container.textContent, "3");
      assert.deepEqual(serverValues(await readScore(scope, "B")), [3]);
      await act(async () => {
        hung.resolve();
        await tick();
      });
      assert.deepEqual(serverValues(await readScore(scope, "A")), [3]);
      await render(null);
    },
  );
}
