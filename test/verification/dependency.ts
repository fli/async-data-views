import assert from "node:assert/strict";
import { createElement as h } from "react";
import { defineDerivedResource } from "async-data-views";
import { readForClient } from "async-data-views/next";
import { useResourceView, useViewSnapshot } from "async-data-views/react";
import { container, render } from "../dom.ts";
import { required, string, tick } from "../fixtures.ts";
import { score } from "../score.ts";
import type { Facts, State } from "./graph.ts";
import { readers, resourceHarness, type resourceState } from "./replay.ts";

function phase(value: number) {
  if (value === -2) {
    return "cold";
  }
  return value === -1 ? "failed" : value === 0 ? "pending" : "ready";
}

export function dependencyState({
  active,
  cached,
  kept,
  parent,
  writing,
  retired,
}: Facts) {
  assert.ok(
    typeof active === "number" &&
      typeof cached === "number" &&
      typeof kept === "number",
  );
  assert.ok(
    typeof parent === "number" &&
      typeof writing === "boolean" &&
      typeof retired === "boolean",
  );
  return {
    active,
    kept,
    writing,
    retired,
    phase: phase(cached),
    parent: { phase: phase(parent), kept: parent },
  } as const;
}

type Dependency = State<ReturnType<typeof dependencyState>>;
type Resource = State<ReturnType<typeof resourceState>>;
const setup = ["Publish(1)", "BeginWrite", "Refresh"];

function abstract(action: string) {
  switch (action) {
    case "Join":
      return "Read";
    case "Publish":
      return "Publish(2)";
    case "Invalidate":
      return "Invalidate(0)";
    case "Late":
      return "Late(3)";
    default:
      return action;
  }
}

// Traverse the product. Different histories can pair the same concrete
// state with different alternating attempt labels in Resource.
export function refine(dependency: Dependency, resource: Resource) {
  const pairs = new Map<Dependency, Set<Resource>>();
  function relate(child: Dependency, leaf: Resource) {
    const seen = pairs.get(child) ?? new Set<Resource>();
    if (seen.has(leaf)) {
      return;
    }
    seen.add(leaf);
    pairs.set(child, seen);
    const { kept, writing, retired, phase: status, active } = child.value;
    const { attempt, ...facts } = leaf.value;
    assert.deepEqual(facts, {
      kept,
      high: kept,
      writing,
      retired,
      phase: status,
    });
    assert.equal(attempt !== null, active !== 0);
    for (const [action, next] of child.next) {
      const after = required(leaf.next.get(abstract(action)));
      if (active !== 0 && next.value.active !== 0) {
        assert.equal(
          attempt === after.value.attempt,
          active === next.value.active,
        );
      }
      relate(next, after);
    }
  }
  relate(
    dependency,
    setup.reduce((state, action) => required(state.next.get(action)), resource),
  );
  return pairs.size;
}

const summary = defineDerivedResource({
  id: "summary",
  keySchema: string,
  dependencies: { score },
  getKeys: (key) => ({ score: key }),
}).select((values) => values.score);

interface Timing {
  readonly batchSize: number;
  readonly beforeWrite: number;
  readonly beforeJoin: number;
}

export async function replayDependency(
  initial: Dependency,
  path: readonly string[],
  timing?: Timing,
) {
  const { scope, ports, perform } = resourceHarness(timing?.batchSize);
  const run = (action: string) => perform({ key: "A", action }, false);
  const query = { scope, resource: summary, key: "A" };
  const parent = readers(() => readForClient(query));
  function Summary() {
    const view = useResourceView(query);
    return useViewSnapshot({ view }).data;
  }
  let current = initial;
  const pending: Promise<void>[] = [];
  try {
    for (const action of setup) {
      // oxlint-disable-next-line no-await-in-loop -- Dispatch the command before starting the refresh.
      await run(action);
    }
    for (const action of ["Start", ...path]) {
      if (action !== "Start") {
        current = required(current.next.get(action));
        if (action === "Join") {
          parent.probe(scope, "A");
        } else {
          pending.push(run(abstract(action)));
        }
      }
      if (
        timing &&
        action !== "Start" &&
        action !== "Join" &&
        action !== "Reply(3)"
      ) {
        const delay =
          action === "Invalidate" ? timing.beforeJoin : timing.beforeWrite;
        for (let i = 0; i < delay; i++) {
          // oxlint-disable-next-line no-await-in-loop -- Zero means exactly the same JS turn.
          await Promise.resolve();
        }
        continue;
      }
      // oxlint-disable-next-line no-await-in-loop -- A scheduled group has one observation point.
      await Promise.all(pending);
      pending.length = 0;
      const state = current.value;
      // A reader started before the race could finish on either side of
      // the write. Only readers begun after invalidation owe the new value.
      if (!timing || action !== "Start") {
        ports.A.probe(scope, "A");
      }
      // oxlint-disable-next-line no-await-in-loop -- Neither the retired read nor its replacement need have replied.
      await tick();
      ports.A.verify("A", state, state.writing ? 1 : 2);
      parent.verify("A", state.parent);
      if (state.parent.phase === "ready") {
        // oxlint-disable-next-line no-await-in-loop -- The projection must match its serialized leaf.
        await render(h(Summary));
        assert.equal(container.textContent, String(state.parent.kept));
        // oxlint-disable-next-line no-await-in-loop -- Release the subscription before the next event.
        await render(null);
      }
    }
  } catch (cause) {
    throw new Error(path.join(" → ") + " " + JSON.stringify(timing ?? {}), {
      cause,
    });
  } finally {
    await render(null);
    scope.dispose();
  }
}
