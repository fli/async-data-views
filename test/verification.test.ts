import assert from "node:assert/strict";
import { test } from "node:test";
import * as fc from "fast-check";
import {
  completeHistories,
  explore,
  histories,
  model,
  roundTrips,
  type State,
} from "./verification/graph.ts";
import * as runtime from "./verification/runtime.ts";

function verify<T>(
  description: string,
  graph: {
    readonly initial: State<T>;
    readonly states: number;
    readonly edges: number;
  },
  expected: readonly [states: number, edges: number, completePaths?: number],
  run: (initial: State<T>, path: readonly string[]) => Promise<void>,
) {
  void test(description, async (t) => {
    const [states, edges, complete] = expected;
    assert.deepEqual([graph.states, graph.edges], [states, edges]);
    const paths =
      complete === undefined
        ? histories(graph.initial)
        : completeHistories(graph.initial);
    let count = 0;
    for (const path of paths) {
      // oxlint-disable-next-line no-await-in-loop -- React traces share a single DOM root.
      await run(graph.initial, path);
      count++;
    }
    assert.equal(count, complete ?? edges);
    t.diagnostic(
      states + " states, " + edges + " transitions, " + count + " histories",
    );
  });
}

const graph = await explore(model("Resource"), runtime.resourceState);
verify(
  "every checked resource transition agrees with the package",
  graph,
  [126, 2214],
  (initial, path) =>
    runtime.replay(
      initial,
      // A final demand also exposes unintended cache hits in cold states.
      [...path, "Read"].map((action) => ({ key: "A", action })),
    ),
);

const batch = await explore(model("Batch"), runtime.batchState);
verify(
  "two keys share one batch until the final reader retires",
  batch,
  [43, 468],
  runtime.replayBatch,
);

void test("same-turn publications wake both readers in either order", async () => {
  const deliveries = [...batch.actions].filter((label) =>
    /^Deliver\((?:0,[1-3]|[1-3],0)\)$/u.test(label),
  );
  let count = 0;
  for (const first of deliveries) {
    for (const second of deliveries) {
      if (first.startsWith("Deliver(0,") !== second.startsWith("Deliver(0,")) {
        // oxlint-disable-next-line no-await-in-loop -- Give each pair a new physical batch.
        await runtime.replayBatch(batch.initial, [
          [first, second],
          "Complete(3,3)",
        ]);
        count++;
      }
    }
  }
  assert.equal(count, 18);
});

const receipts = await explore(model("Receipt"), runtime.receiptState);
verify(
  "command recovery follows receipts independently of resource versions",
  receipts,
  [52, 218],
  runtime.replayReceipt,
);

void test("a second lost reply permits another recovery on the same token", async () => {
  const paths = [...roundTrips(receipts.initial)];
  assert.equal(paths.length, 69);
  assert.ok(
    paths.some(
      (path) =>
        path.filter((step) => step === "Recover").length === 2 &&
        path.at(-1) === "Confirm(FALSE,FALSE)",
    ),
  );
  await Promise.all(
    paths.map((path) =>
      runtime.replayReceipt(
        receipts.initial,
        // A terminal receipt is reusable until the scope closes.
        path.at(-1)?.startsWith("Confirm(") === true
          ? [...path, "Recover", "Dispose", "Recover"]
          : path,
      ),
    ),
  );
});

const dependency = await explore(model("Dependency"), runtime.dependencyState);
void test("every dependency step implements an abstract resource step", () => {
  assert.equal(
    runtime.refine(dependency.initial, graph.initial),
    dependency.states,
  );
});

verify(
  "a waiting projection follows its leaf across an invalidating write",
  dependency,
  [20, 50, 46],
  runtime.replayDependency,
);

for (const outcome of ["Reply(2)", "Reply(0)", "Publish"]) {
  void test(
    "invalidation racing " + outcome + " cannot strand or poison a projection",
    async () => {
      const path = [outcome, "Invalidate", "Join", "Reply(3)"];
      for (const batchSize of [1, 8]) {
        for (let beforeWrite = 0; beforeWrite <= 8; beforeWrite++) {
          for (const beforeJoin of [0, 1, 3]) {
            // oxlint-disable-next-line no-await-in-loop -- Each schedule owns the root.
            await runtime.replayDependency(dependency.initial, path, {
              batchSize,
              beforeWrite,
              beforeJoin,
            });
          }
        }
      }
    },
  );
}

const owner = await explore(model("Owner"), runtime.ownerState);

verify(
  "only the committed selection retains write authority across React retries",
  owner,
  [29, 71, 94],
  runtime.replayOwner,
);

const key = fc.constantFrom<runtime.Key>("A", "B");
const choices = fc.constantFrom(
  "Read",
  "Refresh",
  "Refresh",
  ...[...graph.actions].filter((label) => label !== "Dispose").toSorted(),
);

void test("independent keys share one scope through long, shrinkable histories", async (t) => {
  const seed = Number(process.env["ADV_SEED"] ?? 0xada7a);
  const numRuns = Number(process.env["ADV_RUNS"] ?? 64);
  assert.ok(Number.isSafeInteger(seed));
  assert.ok(Number.isSafeInteger(numRuns) && numRuns > 0);
  let steps = 0;
  await fc.assert(
    fc.property(
      fc.array(fc.record({ key, action: choices }), {
        size: "max",
        maxLength: 80,
      }),
      async (events) => {
        const states = { A: graph.initial, B: graph.initial };
        const trace = events.filter((event) => {
          const next = states[event.key].next.get(event.action);
          if (!next) {
            return false;
          }
          states[event.key] = next;
          if (event.action === "Evict") {
            const other = event.key === "A" ? "B" : "A";
            states[other] = states[other].next.get("Evict") ?? assert.fail();
          }
          return true;
        });
        steps += trace.length;
        await runtime.replay(graph.initial, [
          ...trace,
          { key: "A", action: "Dispose" },
        ]);
      },
    ),
    { seed, numRuns, path: process.env["ADV_PATH"] ?? "" },
  );
  t.diagnostic(steps + " generated steps, seed " + seed);
});
