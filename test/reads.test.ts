import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement as h, act } from "react";
import { createScope } from "async-data-views";
import { useViewSnapshot, useResourceView } from "async-data-views/react";
import { readForClient } from "async-data-views/next";
import { course, makeCourseSnapshot } from "./course.ts";
import { container, render } from "./dom.ts";
import { tick } from "./fixtures.ts";

for (const maxBatchSize of [1, 40]) {
  void test(
    "one read contract loads 83 unique keys with maxBatchSize " + maxBatchSize,
    async () => {
      const batches: string[][] = [];
      const scope = createScope({
        scopeKey: "teacher",
        bindings: [
          course.bind({
            maxBatchSize,
            read: async ({ keys, scopeKey }) => {
              assert.equal(scopeKey, "teacher");
              batches.push([...keys]);
              return keys
                .toReversed()
                .map((key) => makeCourseSnapshot(key, "1", "name" + key));
            },
          }),
        ],
      });
      const ids = Array.from({ length: 83 }, (_, i) => String(i));
      const requests = [...ids, ...ids].map((key) =>
        readForClient({ scope, resource: course, key }),
      );
      await Promise.all(requests);
      assert.deepEqual(batches.flat(), ids);
      assert.deepEqual(
        batches.map((batch) => batch.length),
        maxBatchSize === 1 ? Array.from({ length: 83 }, () => 1) : [40, 40, 3],
      );
      scope.dispose();
    },
  );
}
void test("separate views can start together before any snapshot suspends", async () => {
  const wait = Promise.withResolvers<void>();
  const batches: string[][] = [];
  const scope = createScope({
    scopeKey: "teacher",
    bindings: [
      course.bind({
        maxBatchSize: 40,
        read: async ({ keys }) => {
          batches.push([...keys]);
          await wait.promise;
          return keys
            .toReversed()
            .map((key) => makeCourseSnapshot(key, "1", "name" + key));
        },
      }),
    ],
  });
  function Owner() {
    const a = useResourceView({ scope, resource: course, key: "A" });
    const b = useResourceView({ scope, resource: course, key: "B" });
    const left = useViewSnapshot({ view: a });
    const right = useViewSnapshot({ view: b });
    return left.data.title + right.data.title;
  }
  await render(h(Owner));
  assert.equal(container.textContent, "initial");
  assert.deepEqual(batches, [["A", "B"]]);
  await act(async () => {
    wait.resolve();
    await tick();
  });
  assert.equal(container.textContent, "nameAnameB");
  assert.deepEqual(batches, [["A", "B"]]);
  await render(null);
  scope.dispose();
});
