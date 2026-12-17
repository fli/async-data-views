import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement as h } from "react";
import { createScope } from "async-data-views";
import { readForClient } from "async-data-views/next";
import { useResourceView, useViewSnapshot } from "async-data-views/react";
import { course, makeCourseSnapshot } from "./course.ts";
import { summary } from "./projection.ts";
import { render, container } from "./dom.ts";
void test("a derived resource reuses server data without a browser read", async () => {
  const fetched: string[][] = [];
  const scope = createScope({
    scopeKey: "viewer",
    bindings: [
      course.bind({
        maxBatchSize: 40,
        read: async ({ keys }) => {
          fetched.push([...keys]);
          return keys.map((id) => makeCourseSnapshot(id, "1", id));
        },
      }),
    ],
  });
  const serverData = await readForClient({
    scope,
    resource: summary,
    key: "A",
  });
  scope.dispose();
  const client = createScope({
    scopeKey: "viewer",
    bindings: [
      course.bind({
        maxBatchSize: 40,
        read: async () => {
          throw new Error("Extra read");
        },
      }),
    ],
  });
  function Screen() {
    const view = useResourceView({
      scope: client,
      resource: summary,
      key: "A",
      serverData,
    });
    const snapshot = useViewSnapshot({ view });
    const label: string = snapshot.data;
    return label;
  }
  await render(h(Screen));
  assert.equal(container.textContent, "AA2");
  assert.deepEqual(fetched, [["A", "A2"]]);
  await render(null);
  client.dispose();
});
