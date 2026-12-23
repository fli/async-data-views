import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as h, useLayoutEffect } from "react";
import { createScope } from "async-data-views";
import { container, render } from "./dom.ts";
import { Slot, tick } from "./fixtures.ts";
import { readScore, score, scoreSnapshot, useScore } from "./score.ts";

void test("refresh makes progress past a hung read, coalesces simultaneous retries and ignores the late reply", async () => {
  const stuck = Promise.withResolvers<void>();
  const attempts: AbortSignal[] = [];
  const scope = createScope({
    scopeKey: "viewer",
    bindings: [
      score.bind({
        maxBatchSize: 1,
        async read({ keys: [key], signal }) {
          attempts.push(signal);
          const n = attempts.length;
          if (n === 2) {
            await stuck.promise;
            return [scoreSnapshot(key, 99)];
          }
          return [scoreSnapshot(key, n)];
        },
      }),
    ],
  });
  const latest = new Slot<ReturnType<typeof useScore>>();
  function Screen() {
    const editor = useScore(scope, "A");
    useLayoutEffect(() => {
      latest.current = editor;
    });
    return editor.snapshot.data;
  }
  await render(h(Screen));
  await act(async () => {
    void latest.current.view.update({ type: "refresh" });
    await tick();
  });
  assert.equal(attempts.length, 2);
  assert.equal(container.textContent, "1");
  const completed: string[] = [];
  await act(async () => {
    for (let i = 0; i < 3; i++) {
      void latest.current.view.update({ type: "refresh" }).then((result) => {
        completed.push(result.status);
      });
    }
    await tick();
  });
  assert.equal(container.textContent, "3");
  assert.deepEqual(completed, ["scheduled", "scheduled", "scheduled"]);
  await act(async () => {
    stuck.resolve();
    await tick();
  });
  assert.equal(container.textContent, "3");
  assert.equal(attempts.length, 3);
  assert.equal(attempts[1]?.aborted, true);
  assert.equal(latest.current.snapshot.data, 3);
});

for (const maxBatchSize of [1, 2]) {
  void test(
    "disposing in the first read stops later requests at batch size " +
      String(maxBatchSize),
    async () => {
      const sent: string[] = [];
      const scope = createScope({
        scopeKey: "viewer",
        bindings: [
          score.bind({
            maxBatchSize,
            async read({ keys, signal }) {
              sent.push(...keys);
              scope.dispose();
              signal.throwIfAborted();
              return [];
            },
          }),
        ],
      });
      const replies = ["A", "B", "C", "D"].map((key) => readScore(scope, key));
      await Promise.all(
        replies.map(async (reply) =>
          assert.rejects(reply, /no longer available/u),
        ),
      );
      assert.deepEqual(sent, maxBatchSize === 1 ? ["A"] : ["A", "B"]);
    },
  );
}
