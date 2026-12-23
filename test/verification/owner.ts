import assert from "node:assert/strict";
import { act, createElement as h, use, useLayoutEffect } from "react";
import {
  createScope,
  executeCommand,
  type ViewSnapshot,
} from "async-data-views";
import { container, render } from "../dom.ts";
import { required, Slot, tick } from "../fixtures.ts";
import { change, score, scoreSnapshot, useScore } from "../score.ts";
import type { Facts, State } from "./graph.ts";

export function ownerState({ requested, prepared, committed, failed }: Facts) {
  assert.ok(typeof requested === "string" && typeof prepared === "string");
  assert.ok(typeof committed === "string" && typeof failed === "boolean");
  return { requested, prepared, committed, failed } as const;
}

type Selection = ReturnType<typeof ownerState>;
type Snapshot = ViewSnapshot<typeof score>;

function candidate() {
  return {
    read: Promise.withResolvers<void>(),
    gate: Promise.withResolvers<void>(),
  };
}

function owner() {
  const held = { B: candidate(), C: candidate() };
  const dispatches: string[] = [];
  const scope = createScope({
    scopeKey: "viewer",
    bindings: [
      score.bind({
        maxBatchSize: 1,
        async read({ keys: [key] }) {
          if (key === "B" || key === "C") {
            await held[key].read.promise;
          }
          return [scoreSnapshot(key, 1)];
        },
      }),
      change.bind({
        async execute({ payload }) {
          dispatches.push(payload.key);
          // Probe authority without publishing data or invalidating the key.
          return { status: "rejected", reason: "probe", snapshots: [] };
        },
      }),
    ],
  });
  const attempted = new Set<Snapshot>();
  const commits: string[] = [];
  const last = new Slot<ReturnType<typeof useScore>>();
  function Screen({ id }: { readonly id: string }) {
    const current = useScore(scope, id);
    const { snapshot } = current;
    attempted.add(snapshot);
    useLayoutEffect(() => {
      commits.push(snapshot.key);
      last.current = current;
    });
    if (snapshot.key === "B" || snapshot.key === "C") {
      use(held[snapshot.key].gate.promise);
    }
    return snapshot.key;
  }

  async function perform(action: string) {
    if (action === "Unmount" || action === "Done") {
      await render(null);
      return;
    }
    if (action === "Start") {
      await render(h(Screen, { id: "A" }));
      return;
    }
    const [, event, key] = required(/^(\w+)\("([BC])"\)$/u.exec(action));
    assert.ok(key === "B" || key === "C");
    if (event === "Request") {
      await render(h(Screen, { id: key }));
      return;
    }
    const offline = new Error("Replacement failed");
    try {
      await act(async () => {
        if (event === "Prepare") {
          held[key].read.resolve();
        } else if (event === "Release") {
          held[key].gate.resolve();
        } else {
          assert.equal(event, "Fail");
          held[key].read.reject(offline);
        }
        await tick();
      });
    } catch (error) {
      assert.notEqual(
        error,
        offline,
        "The replacement error reached the committed view",
      );
      throw error;
    }
  }

  return { scope, perform, attempted, commits, last, dispatches };
}

function observe(
  { committed, requested, prepared, failed }: Selection,
  commits: readonly string[],
  attempted: readonly Snapshot[],
  latest: Readonly<ReturnType<typeof useScore>>,
) {
  assert.equal(container.textContent, committed);
  for (const value of commits) {
    assert.equal(value, committed, "Unexpected intermediate commit");
  }
  if (prepared !== "") {
    assert.ok(
      attempted.some((snapshot) => snapshot.key === prepared),
      "Expected a suspended render",
    );
  }
  if (committed !== "") {
    assert.equal(latest.snapshot.key, committed);
    assert.equal(latest.view.matchesRequestedKey, committed === requested);
    assert.equal(
      latest.view.updateState.status,
      failed ? "failed" : committed === requested ? "idle" : "preparing",
    );
  }
}

export async function replayOwner(
  initial: State<Selection>,
  path: readonly string[],
) {
  const { scope, perform, attempted, commits, last, dispatches } = owner();
  let current = initial;
  const history: string[] = [];
  try {
    for (const event of ["Start", ...path]) {
      if (event !== "Start") {
        history.push(event);
        current = required(current.next.get(event));
      }
      // oxlint-disable-next-line no-await-in-loop -- Observe the DOM after each React turn.
      await perform(event);
      const snapshots = [...attempted];
      observe(current.value, commits.splice(0), snapshots, last.current);
      const { committed } = current.value;
      // oxlint-disable-next-line no-await-in-loop -- All previous renders are challenged on every step.
      await Promise.all(
        snapshots.map(async (target) => {
          const result = await executeCommand({
            command: change,
            target,
            input: 2,
          });
          if (committed !== "" && target === last.current.snapshot) {
            assert.equal(result.status, "rejected");
          } else {
            assert.deepEqual(result, {
              status: "not-started",
              reason: "stale",
            });
          }
        }),
      );
      assert.deepEqual(
        dispatches.splice(0),
        committed === "" ? [] : [committed],
      );
    }
  } catch (cause) {
    throw new Error(history.join(" → "), { cause });
  } finally {
    await render(null);
    scope.dispose();
  }
}
