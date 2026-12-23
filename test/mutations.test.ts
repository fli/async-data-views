import assert from "node:assert/strict";
import { test } from "node:test";
import { check, parseConfig } from "tla-ts";
import {
  batchFaults,
  faults,
  deferred,
  staleParent,
  failedSelection,
  synchronous,
  type Fault,
  mutant,
  receiptFaults,
} from "./verification/faults.ts";
import { explore, model } from "./verification/graph.ts";
import * as runtime from "./verification/runtime.ts";

const graph = await explore(model("Resource"), runtime.resourceState);
const batch = await explore(model("Batch"), runtime.batchState);
const receipts = await explore(model("Receipt"), runtime.receiptState);

function controls(
  cases: readonly Fault[],
  run: (
    build: Readonly<typeof runtime>,
    path: readonly string[],
  ) => Promise<void>,
) {
  for (const fault of cases) {
    const [name, , , , path] = fault;
    void test("replay detects a runtime that would " + name, async () => {
      await run(runtime, path);
      const broken = await mutant(fault);
      await assert.rejects(
        run(broken, path),
        (error: unknown) =>
          error instanceof Error &&
          error.cause instanceof assert.AssertionError,
      );
    });
  }
}

controls(faults, (build, path) =>
  build.replay(
    graph.initial,
    [...path, "Read"].map((action) => ({ key: "A", action })),
  ),
);
controls(batchFaults, (build, path) => build.replayBatch(batch.initial, path));
controls(receiptFaults, (build, path) =>
  build.replayReceipt(receipts.initial, path),
);

const dependency = await explore(model("Dependency"), runtime.dependencyState);
const owner = await explore(model("Owner"), runtime.ownerState);
controls([synchronous], (build, path) =>
  build.replayBatch(batch.initial, [path]),
);
controls([deferred], (build, path) =>
  build.replayDependency(dependency.initial, path, {
    batchSize: 1,
    beforeWrite: 3,
    beforeJoin: 0,
  }),
);
controls([staleParent], (build, path) =>
  build.replayDependency(dependency.initial, path),
);
controls([failedSelection], (build, path) =>
  build.replayOwner(owner.initial, path),
);

// Extend the model with a forbidden action. The liveness controls instead
// withhold fairness. No control edits the specification or its properties.
for (const [spec, property, fault] of [
  [
    "Receipt",
    "Stable",
    'Final /\\ phase\' = "unknown" /\\ UNCHANGED <<applied, token, closed, version>>',
  ],
  [
    "Receipt",
    "NoReplay",
    'token /\\ phase\' = "execute" /\\ UNCHANGED <<applied, token, closed, version>>',
  ],
  [
    "Receipt",
    "Honest",
    'applied /\\ phase\' = "rejected" /\\ UNCHANGED <<applied, token, closed, version>>',
  ],
  ["Resource", "Monotone", "high > 1 /\\ Observe(1)"],
  ["Resource", "NoRevival", "Closed /\\ Observe(1)"],
  [
    "Resource",
    "LateIsSilent",
    "retired /\\ retired' = FALSE /\\ phase' = \"failed\" /\\ UNCHANGED <<high, kept, writing>>",
  ],
  ["Resource", "Progress", "FALSE"],
  [
    "Batch",
    "Lifetime",
    "NeedsReply /\\ aborted' = TRUE /\\ UNCHANGED <<a,b,outstanding>>",
  ],
  [
    "Batch",
    "RetiredRowsStable",
    "outstanding /\\ a = 1 /\\ a' = 3 /\\ outstanding' = FALSE /\\ UNCHANGED <<b, aborted>>",
  ],
  [
    "Dependency",
    "Joinable",
    "cached = 2 /\\ active' = 1 /\\ UNCHANGED <<cached, kept, parent, writing, retired>>",
  ],
  [
    "Dependency",
    "Coherent",
    "cached = 3 /\\ parent' = 2 /\\ UNCHANGED <<active, cached, kept, writing, retired>>",
  ],
  ["Dependency", "Fresh", "~writing /\\ Finish(2) /\\ UNCHANGED retired"],
  ["Dependency", "Follow", "FALSE"],
  [
    "Owner",
    "Selection",
    "failed /\\ committed' = requested /\\ UNCHANGED <<requested, prepared, pending, gates, failed>>",
  ],
  [
    "Owner",
    "CommitOnly",
    "requested \\in pending /\\ committed' = requested /\\ UNCHANGED <<requested, prepared, pending, gates, failed>>",
  ],
  [
    "Owner",
    "Detached",
    'requested = None /\\ requested\' = "A" /\\ UNCHANGED <<prepared, committed, pending, gates, failed>>',
  ],
] as const) {
  void test("TLA-ts produces a counterexample for " + property, async () => {
    const original = model(spec);
    const { invariants, properties } = parseConfig(original.config);
    assert.ok([...invariants, ...properties].includes(property));
    const kind = invariants.includes(property) ? "INVARIANT" : "PROPERTY";
    const result = await check({
      source: [
        "---- MODULE Counterexample ----",
        "EXTENDS " + spec,
        "Fault == " + fault,
        "Unsafe == Init /\\ [][Next \\/ Fault]_vars",
        "====",
      ].join("\n"),
      loadModule: (name) => (name === spec ? original.source : undefined),
      config: "SPECIFICATION Unsafe\n" + kind + " " + property,
    });
    assert.equal(
      result.violation?.name,
      property,
      JSON.stringify(result.failure),
    );
    assert.ok(result.violation.trace.length > 1);
  });
}
