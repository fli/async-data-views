import assert from "node:assert/strict";
import { test } from "node:test";
import {
  act,
  createElement as h,
  memo,
  Suspense,
  useLayoutEffect,
  use,
} from "react";
import {
  defineSchema,
  createScope,
  createResourceSnapshot,
  defineResource,
  defineDerivedResource,
  type ResourceSnapshot,
} from "async-data-views";
import {
  useResourceView,
  useViewSnapshot,
  type ResourceView,
} from "async-data-views/react";
import { render, container } from "./dom.ts";
import { required, number, compare, string, Slot } from "./fixtures.ts";
import {
  readScore,
  score,
  scoreSnapshot,
  scoreSource,
  useScore,
} from "./score.ts";

void test("suspending more rows than the idle cache holds reads each key once and updates only the changed row", async () => {
  const size = 300;
  const source = scoreSource();
  const batches: number[] = [];
  const changed = new Set<number>();
  const scope = createScope({
    scopeKey: "teacher",
    sources: [source.connect],
    bindings: [
      score.bind({
        maxBatchSize: size,
        read: async ({ keys }) => {
          batches.push(keys.length);
          assert.equal(batches.length, 1);
          return keys.map((key) => scoreSnapshot(key, 1, Number(key)));
        },
      }),
    ],
  });
  function Row({ id }: { readonly id: number }) {
    const { snapshot } = useScore(scope, String(id));
    useLayoutEffect(() => {
      changed.add(id);
    });
    return h("i", null, snapshot.data);
  }
  await render(
    h(
      "main",
      null,
      ...Array.from({ length: size }, (_, id) =>
        h(Suspense, { key: id, fallback: "pending" }, h(Row, { id })),
      ),
    ),
  );
  const rows = container.querySelectorAll("i");
  assert.equal(rows.length, size);
  assert.deepEqual(batches, [size]);
  changed.clear();
  await act(async () => {
    source.publish("63", 2, 9999);
  });
  assert.equal(rows[63]?.textContent, "9999");
  assert.deepEqual([...changed], [63]);
  assert.deepEqual(batches, [size]);
  await render(null);
  scope.dispose();
});

void test("an unchanged resource view lets memoized children skip unrelated parent updates", async () => {
  const source = scoreSource();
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
  const commits: number[] = [];
  const Row = memo(function Row({
    view,
  }: {
    readonly view: ResourceView<typeof score>;
  }) {
    const snapshot = useViewSnapshot({ view });
    useLayoutEffect(() => {
      commits.push(snapshot.data);
    });
    return h("i", null, snapshot.data);
  });
  function Owner({ title }: { readonly title: string }) {
    const view = useResourceView({ scope, resource: score, key: "A" });
    return h("section", null, title, h(Row, { view }));
  }
  await render(h(Owner, { title: "before" }));
  commits.length = 0;
  await render(h(Owner, { title: "after" }));
  assert.equal(container.textContent, "after1");
  assert.equal(commits.length, 0);
  await act(async () => {
    source.publish("A", 2);
  });
  assert.equal(container.textContent, "after2");
  assert.equal(commits.at(-1), 2);
  await render(null);
  scope.dispose();
});

void test("an abandoned render releases its rows back to the bounded idle cache", async (t) => {
  const expiry: AbortController[] = [];
  t.mock.method(AbortSignal, "timeout", () => {
    const controller = new AbortController();
    expiry.push(controller);
    return controller.signal;
  });
  const size = 300;
  const blocked = Promise.withResolvers<void>();
  const batches: number[] = [];
  const scope = createScope({
    scopeKey: "viewer",
    bindings: [
      score.bind({
        maxBatchSize: size,
        async read({ keys }) {
          batches.push(keys.length);
          return keys.map((key) => scoreSnapshot(key, 1));
        },
      }),
    ],
  });
  function Row({ id }: { readonly id: number }) {
    useResourceView({ scope, resource: score, key: String(id) });
    return null;
  }
  function Hold() {
    use(blocked.promise);
    return null;
  }
  await render(
    h(
      "main",
      null,
      ...Array.from({ length: size }, (_, id) => h(Row, { key: id, id })),
      h(Hold),
    ),
  );
  assert.equal(container.textContent, "initial");
  await render(null);
  assert.deepEqual(batches, [size]);
  assert.equal(expiry.length, 1);
  await readScore(scope, "0");
  assert.deepEqual(batches, [size]);
  const clock = t.mock.method(
    performance,
    "now",
    () => Number.MAX_SAFE_INTEGER,
  );
  required(expiry[0]).abort();
  clock.mock.restore();
  assert.equal(expiry.length, 1);
  await readScore(scope, "0");
  assert.deepEqual(batches, [size, 1]);
  scope.dispose();
});

const scores = defineResource({
  id: "scores",
  keySchema: string,
  rawDataSchema: defineSchema({
    parse(input: unknown) {
      assert.ok(Array.isArray(input));
      return input.map((item: unknown) => number.parse(item));
    },
  }),
  compareRevisions: compare,
}).decode((values) => values);

function listFixture(initial: readonly number[]) {
  let reads = 0;
  let projections = 0;
  const publish = new Slot<(row: ResourceSnapshot) => void>();
  const derived = defineDerivedResource({
    id: "scores.copy",
    keySchema: string,
    dependencies: { scores },
    getKeys: (key) => ({ scores: key }),
  }).select(({ scores: values }) => {
    projections++;
    return values;
  });
  function row(revision: string, rawData: readonly number[]) {
    return createResourceSnapshot({
      resource: scores,
      key: "all",
      revision,
      rawData,
    });
  }
  const scope = createScope({
    scopeKey: "viewer",
    sources: [
      (source) => {
        publish.current = source.publish;
        return () => {};
      },
    ],
    bindings: [
      scores.bind({
        maxBatchSize: 1,
        async read() {
          reads++;
          return [row("1", initial)];
        },
      }),
    ],
  });
  return {
    scope,
    derived,
    get reads() {
      return reads;
    },
    get projections() {
      return projections;
    },
    publish(values: readonly number[]) {
      publish.current(row("2", values));
    },
  };
}

for (const layout of ["shared list", "derived list", "memoized rows"]) {
  void test(`128 rows with ${layout} share one read and receive live changes without refetching`, async () => {
    const initial = Array.from({ length: 128 }, (_, id) => id);
    const fixture = listFixture(initial);
    const { scope } = fixture;
    const resource = layout === "derived list" ? fixture.derived : scores;
    const changed = new Set<number>();
    function useScores() {
      const view = useResourceView({ scope, resource, key: "all" });
      return useViewSnapshot({ view }).data;
    }
    function useCount(id: number) {
      useLayoutEffect(() => {
        changed.add(id);
      });
    }
    const MemoizedRow = memo(function MemoizedRow({
      id,
      value,
    }: {
      readonly id: number;
      readonly value: number;
    }) {
      useCount(id);
      return h("i", null, value);
    });
    function Owner() {
      return useScores().map((value, id) =>
        h(MemoizedRow, { key: id, id, value }),
      );
    }
    function Reader({ id }: { readonly id: number }) {
      const value = useScores()[id];
      useCount(id);
      return h("i", null, value);
    }
    await render(
      layout === "memoized rows"
        ? h(Owner)
        : h(
            "section",
            null,
            ...initial.map((id) =>
              h(Suspense, { key: id, fallback: null }, h(Reader, { id })),
            ),
          ),
    );
    assert.equal(changed.size, initial.length);
    assert.equal(fixture.reads, 1);
    assert.equal(fixture.projections, layout === "derived list" ? 1 : 0);
    changed.clear();
    await act(async () => {
      fixture.publish(initial.with(63, 9999));
    });
    assert.equal(fixture.reads, 1);
    assert.equal(fixture.projections, layout === "derived list" ? 2 : 0);
    assert.equal(container.querySelectorAll("i")[63]?.textContent, "9999");
    if (layout === "memoized rows") {
      assert.deepEqual([...changed], [63]);
    } else {
      assert.ok(changed.has(63));
    }
    await render(null);
    scope.dispose();
  });
}
