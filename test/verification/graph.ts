import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { check } from "tla-ts";

export function model(
  name: "Resource" | "Batch" | "Receipt" | "Dependency" | "Owner",
) {
  return {
    source: readFileSync(new URL(name + ".tla", import.meta.url), "utf8"),
    config: readFileSync(new URL(name + ".cfg", import.meta.url), "utf8"),
  };
}

export type Facts = Readonly<Record<string, unknown>>;

export interface State<T> {
  readonly value: T;
  readonly next: ReadonlyMap<string, State<T>>;
}

// Retain every labelled edge, including stuttering operations. Two actions
// with the same endpoints can exercise very different paths in the package.
export async function explore<T>(
  spec: Readonly<ReturnType<typeof model>>,
  decode: (facts: Facts) => T,
) {
  const node = (facts: Facts) => ({
    value: decode(facts),
    next: new Map<string, State<T>>(),
  });
  const states = new Map<bigint, ReturnType<typeof node>>();
  const actions = new Set<string>();
  let edges = 0;
  const result = await check({
    ...spec,
    stateGraph: {
      addInitialState(start) {
        assert.equal(states.size, 0);
        states.set(start.fingerprint, node(start.getRecord()));
      },
      addStep(before, after, action) {
        const from = states.get(before.fingerprint);
        assert.ok(from && action);
        const to = states.get(after.fingerprint) ?? node(after.getRecord());
        states.set(after.fingerprint, to);
        assert.ok(!from.next.has(action.signature), action.signature);
        from.next.set(action.signature, to);
        actions.add(action.signature);
        edges++;
      },
    },
  });
  assert.equal(
    result.status,
    "success",
    JSON.stringify(result.failure ?? result.violation),
  );
  const initial: State<T> | undefined = states.values().next().value;
  assert.ok(initial);
  assert.equal(result.queuedStates, 0);
  assert.equal(states.size, result.distinctStates);
  assert.equal(edges + 1, result.generatedStates);
  return { initial, actions, states: states.size, edges };
}

function prefixes<T>(initial: State<T>) {
  const paths = new Map<State<T>, readonly string[]>([[initial, []]]);
  for (const [state, path] of paths) {
    for (const [action, to] of state.next) {
      if (!paths.has(to)) {
        paths.set(to, [...path, action]);
      }
    }
  }
  return paths;
}

// Reconstruct from the initial state each time, never seed the real cache.
export function* histories<T>(initial: State<T>) {
  for (const [state, path] of prefixes(initial)) {
    for (const action of state.next.keys()) {
      yield [...path, action];
    }
  }
}

// A retry can return to the same abstract state with a different promise.
// Exercise every two-step round trip and every next action after returning.
export function* roundTrips<T>(initial: State<T>) {
  for (const [state, path] of prefixes(initial)) {
    for (const [go, next] of state.next) {
      if (state === next) {
        continue;
      }
      for (const [back, end] of next.next) {
        if (end !== state) {
          continue;
        }
        for (const exit of state.next.keys()) {
          yield [...path, go, back, exit];
        }
      }
    }
  }
}

// In an acyclic scenario, follow every branch all the way to completion.
// Include each self-loop once on every visit (e.g. a second parent reader).
export function* completeHistories<T>(
  state: State<T>,
  path: readonly string[] = [],
  ancestors: readonly State<T>[] = [],
): Generator<readonly string[]> {
  assert.ok(!ancestors.includes(state), "Expected an acyclic scenario");
  const steps = [...path];
  for (const [action, next] of state.next) {
    if (next === state) {
      steps.push(action);
    }
  }
  let terminal = true;
  for (const [action, next] of state.next) {
    if (next !== state) {
      terminal = false;
      yield* completeHistories(next, [...steps, action], [...ancestors, state]);
    }
  }
  if (terminal) {
    yield steps;
  }
}
