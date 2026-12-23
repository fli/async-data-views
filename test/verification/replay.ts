import assert from "node:assert/strict";
import { createElement as h, useLayoutEffect, useRef } from "react";
import {
  createScope,
  defineCommand,
  executeCommand,
  ScopeUnavailableError,
  type CommandOperation,
  type CommandResponse,
  type ResourceSnapshot,
  type Scope,
  type ServerData,
} from "async-data-views";
import { useResourceView } from "async-data-views/react";
import { render } from "../dom.ts";
import { number, record, required, Slot, string, tick } from "../fixtures.ts";
import {
  change,
  score,
  readScore,
  scoreSnapshot,
  scoreSource,
  useScore,
} from "../score.ts";
import type { Facts, State } from "./graph.ts";
export { receiptState, replayReceipt } from "./receipt.ts";

export function resourceState({ high, phase, kept, retired, writing }: Facts) {
  assert.ok(typeof high === "number" && typeof writing === "boolean");
  const pending = phase === "pending1" || phase === "pending2";
  assert.ok(
    phase === "cold" ||
      pending ||
      phase === "ready" ||
      phase === "stale" ||
      phase === "failed" ||
      phase === "closed",
  );
  assert.ok(typeof kept === "number" && typeof retired === "boolean");
  return {
    phase: pending ? "pending" : phase,
    attempt: pending ? phase : null,
    high,
    writing,
    kept,
    retired,
  } as const;
}

type ResourceState = ReturnType<typeof resourceState>;
type Expected = Pick<ResourceState, "phase" | "kept">;

export type Key = "A" | "B";
export interface Step {
  readonly key: Key;
  readonly action: string;
}

const submit = defineCommand({
  id: "submit",
  target: "scope",
  inputSchema: string,
  outputSchema: number,
}).prepare(({ input }) => input);

const offline = new Error("Offline");
type Answer = readonly ResourceSnapshot<typeof score>[];

function transport() {
  const calls: { signal: AbortSignal; reply: PromiseWithResolvers<Answer> }[] =
    [];
  const observers = readers();
  let started = 0;
  return {
    read(signal: AbortSignal) {
      started++;
      const reply = Promise.withResolvers<Answer>();
      calls.push({ signal, reply });
      return reply.promise;
    },
    respond(key: Key, late: boolean, revision: number) {
      const matching = calls.filter(({ signal }) => signal.aborted === late);
      assert.ok(matching.length > 0);
      for (const call of matching) {
        calls.splice(calls.indexOf(call), 1);
        if (revision === 0) {
          call.reply.reject(offline);
        } else {
          call.reply.resolve([scoreSnapshot(key, revision)]);
        }
      }
    },
    probe: observers.probe,
    verify(
      key: Key,
      state: Expected & { readonly retired: boolean },
      expectedStarts: number,
    ) {
      assert.equal(started, expectedStarts, key + " dispatch count");
      assert.equal(
        calls.some(({ signal }) => signal.aborted),
        state.retired,
        key + " retired requests",
      );
      assert.equal(
        calls.filter(({ signal }) => !signal.aborted).length,
        state.phase === "pending" ? 1 : 0,
        key + " active requests",
      );
      observers.verify(key, state);
    },
  };
}

export function readers(
  read: (scope: Scope, key: Key) => Promise<unknown> = readScore,
) {
  const waiting = new Set<{ outcome?: unknown }>();
  return {
    probe(this: void, scope: Scope, key: Key) {
      const waiter: { outcome?: unknown } = {};
      waiting.add(waiter);
      void read(scope, key).then(
        (data) => {
          waiter.outcome = data;
        },
        (error: unknown) => {
          waiter.outcome = error;
        },
      );
    },
    verify(key: Key, state: Expected) {
      for (const waiter of waiting) {
        if (state.phase === "pending") {
          assert.ok(!("outcome" in waiter), key + " resolved prematurely");
        } else {
          assert.ok("outcome" in waiter, key + " stranded reader");
          verifyOutcome(waiter.outcome, key, state);
          waiting.delete(waiter);
        }
      }
    },
  };
}

function verifyOutcome(outcome: unknown, key: Key, state: Expected) {
  switch (state.phase) {
    case "ready": {
      const rows = record(outcome)["snapshots"];
      assert.deepEqual(rows, [
        {
          scopeKey: "viewer",
          id: "score",
          key,
          revision: String(state.kept),
          rawData: state.kept,
        },
      ]);
      return;
    }
    case "failed":
      assert.equal(outcome, offline);
      return;
    case "stale":
      assert.ok(
        outcome instanceof Error &&
          /older than the accepted revision/u.test(outcome.message),
      );
      return;
    case "closed":
      assert.ok(outcome instanceof ScopeUnavailableError);
      return;
    case "pending":
    case "cold":
      assert.fail("Unexpected settled reader");
  }
}

// Use the actual React commit path for refresh and server data. Mount just
// the owner so that an unresolved or failed read need not render a value.
async function mount(
  scope: Scope,
  key: Key,
  serverData?: ServerData<typeof score>,
) {
  function Owner() {
    const view = useResourceView({
      scope,
      resource: score,
      key,
      ...(serverData ? { serverData } : {}),
    });
    const started = useRef(false);
    useLayoutEffect(() => {
      if (!serverData && !started.current) {
        started.current = true;
        void view.update({ type: "refresh" });
      }
    });
    return null;
  }
  await render(h(Owner));
  await render(null);
}

async function delivery(key: Key, revision: number) {
  const server = createScope({
    scopeKey: "viewer",
    bindings: [
      score.bind({
        maxBatchSize: 1,
        async read() {
          return [scoreSnapshot(key, revision)];
        },
      }),
    ],
  });
  try {
    return structuredClone(await readScore(server, key));
  } finally {
    server.dispose();
  }
}

function writer() {
  let operation: CommandOperation<typeof change> | undefined;
  let reply: PromiseWithResolvers<CommandResponse<number>> | undefined;
  return {
    dispatch() {
      assert.equal(reply, undefined);
      reply = Promise.withResolvers<CommandResponse<number>>();
      return reply.promise;
    },
    async begin(scope: Scope, key: Key) {
      const target = new Slot<ReturnType<typeof useScore>["snapshot"]>();
      function Editor() {
        const { snapshot } = useScore(scope, key);
        useLayoutEffect(() => {
          target.current = snapshot;
        });
        return null;
      }
      await render(h(Editor));
      operation = executeCommand({
        command: change,
        target: target.current,
        input: 2,
      });
      await render(null);
      assert.ok(reply);
    },
    async complete(key: Key, kind: number, closed: boolean) {
      assert.ok(reply && operation);
      if (kind === 2) {
        reply.reject(offline);
      } else {
        reply.resolve({
          status: "committed",
          output: 2,
          snapshots: kind === 0 ? [] : [scoreSnapshot(key, 2, 1.5)],
        });
      }
      const result = await operation;
      if (kind === 2) {
        assert.equal(result.status, "unknown");
      } else if (kind === 1 && !closed) {
        assert.equal(result.status, "committed-with-unusable-response");
      } else {
        assert.equal(result.status, "committed");
        assert.equal(result.output, 2);
        assert.equal(result.confirmedTarget, null);
      }
      reply = undefined;
      operation = undefined;
    },
  };
}

function resourceScope(maxBatchSize: number) {
  const writes = { A: writer(), B: writer() };
  const ports = { A: transport(), B: transport() };
  const source = scoreSource();
  let revision = 0;
  const scope = createScope({
    scopeKey: "viewer",
    sources: [source.connect],
    bindings: [
      score.bind({
        maxBatchSize,
        read({ keys: [key], signal }) {
          assert.ok(key === "A" || key === "B");
          return ports[key].read(signal);
        },
      }),
      change.bind({
        execute({ payload: { key } }) {
          assert.ok(key === "A" || key === "B");
          return writes[key].dispatch();
        },
      }),
      submit.bind({
        async execute({ payload }) {
          return {
            status: "committed",
            output: revision,
            snapshots: [scoreSnapshot(payload, revision)],
          };
        },
      }),
    ],
  });
  async function publishCommand(key: Key, value: number) {
    revision = value;
    const result = await executeCommand({
      command: submit,
      target: scope,
      input: key,
    });
    assert.equal(result.status, "committed");
    assert.equal(result.output, value);
  }
  return { scope, ports, writes, source, publishCommand };
}

export function resourceHarness(maxBatchSize = 1) {
  const { scope, ports, writes, source, publishCommand } =
    resourceScope(maxBatchSize);
  let pressure = 0;
  async function perform(
    { action, key }: Step,
    closed: boolean,
  ): Promise<void> {
    const port = ports[key];
    const match = required(/^(\w+)(?:\(([0-3])\))?$/u.exec(action));
    const revision = Number(match[2]);
    switch (required(match[1])) {
      case "Read":
        port.probe(scope, key);
        return;
      case "Refresh":
        await mount(scope, key);
        return;
      case "Reply":
      case "Late":
        port.respond(key, match[1] === "Late", revision);
        return;
      case "BeginWrite":
        await writes[key].begin(scope, key);
        return;
      case "Invalidate":
        await writes[key].complete(key, revision, closed);
        return;
      case "Command":
        await publishCommand(key, revision);
        return;
      case "Conflict":
        assert.throws(() => {
          source.publish(key, revision, revision + 10);
        }, /equal revision/u);
        return;
      case "Publish":
        source.publish(key, revision);
        return;
      case "Hydrate":
        await mount(scope, key, await delivery(key, revision));
        return;
      case "Evict":
        for (let i = 0; i < 257; i++) {
          source.publish(String(++pressure), 1);
        }
        return;
      case "Dispose":
        scope.dispose();
        return;
      default:
        assert.fail(action);
    }
  }
  return { scope, perform, ports };
}

const keys: readonly Key[] = ["A", "B"];

export async function replay(
  initial: State<ResourceState>,
  trace: readonly Step[],
) {
  const { scope, perform, ports } = resourceHarness();
  const current = { A: initial, B: initial };
  const starts = { A: 0, B: 0 };
  const history: string[] = [];
  try {
    for (const step of trace) {
      const { key, action } = step;
      history.push(key + "." + action);
      const affected =
        action === "Evict" || action === "Dispose" ? keys : [key];
      for (const k of affected) {
        const before = current[k];
        const after = required(before.next.get(action));
        if (
          after.value.attempt !== null &&
          after.value.attempt !== before.value.attempt
        ) {
          starts[k]++;
        }
        current[k] = after;
      }
      // oxlint-disable-next-line no-await-in-loop -- Each action observes the preceding turn.
      await perform(step, current[key].value.phase === "closed");
      for (const k of keys) {
        if (current[k].value.phase !== "cold") {
          ports[k].probe(scope, k);
        }
      }
      // oxlint-disable-next-line no-await-in-loop -- Drain this turn without awaiting a possibly hung read.
      await tick();
      for (const k of keys) {
        ports[k].verify(k, current[k].value, starts[k]);
      }
    }
  } catch (cause) {
    throw new Error(history.join(" → "), { cause });
  } finally {
    scope.dispose();
  }
}

function row(value: unknown): Expected {
  assert.ok(typeof value === "number" && Number.isInteger(value));
  switch (value) {
    case -2:
      return { phase: "closed", kept: 0 };
    case -1:
      return { phase: "failed", kept: 0 };
    case 0:
      return { phase: "pending", kept: 0 };
    default:
      assert.ok(value > 0 && value <= 3);
      return { phase: "ready", kept: value };
  }
}

export function batchState({ a, b, aborted }: Facts) {
  assert.ok(typeof aborted === "boolean");
  return { A: row(a), B: row(b), aborted } as const;
}

function batchHarness() {
  const source = scoreSource();
  const reply = Promise.withResolvers<Answer>();
  const calls: AbortSignal[] = [];
  let snapshots: Answer = [];
  const scope = createScope({
    scopeKey: "viewer",
    sources: [source.connect],
    bindings: [
      score.bind({
        maxBatchSize: 2,
        read({ keys: batch, signal }) {
          calls.push(signal);
          assert.deepEqual(batch, ["A", "B"]);
          return reply.promise;
        },
      }),
      submit.bind({
        async execute() {
          return { status: "committed", output: 1, snapshots };
        },
      }),
    ],
  });
  function perform(action: string): Promise<void> | undefined {
    if (action === "Dispose") {
      scope.dispose();
      return undefined;
    }
    if (action === "Done") {
      return undefined;
    }
    if (action === "Malformed") {
      snapshots = [scoreSnapshot("A", 3), scoreSnapshot("B", 3, 1.5)];
    } else {
      const match = required(
        /^(Deliver|Complete)\((-?\d),(-?\d)\)$/u.exec(action),
      );
      const a = Number(match[2]);
      const b = Number(match[3]);
      if (match[1] === "Complete") {
        if (a === -1) {
          reply.reject(offline);
        } else {
          reply.resolve([scoreSnapshot("B", b), scoreSnapshot("A", a)]);
        }
        return undefined;
      }
      if (a === 0 || b === 0) {
        source.publish(a === 0 ? "B" : "A", a + b);
        return undefined;
      }
      snapshots = [scoreSnapshot("A", a), scoreSnapshot("B", b)];
    }
    return deliver(action);
  }
  async function deliver(action: string) {
    const result = await executeCommand({
      command: submit,
      target: scope,
      input: "both",
    });
    assert.equal(
      result.status,
      action === "Malformed" ? "committed-with-unusable-response" : "committed",
    );
  }
  return { scope, calls, perform };
}

export async function replayBatch(
  initial: State<ReturnType<typeof batchState>>,
  trace: readonly (string | readonly string[])[],
) {
  const { scope, calls, perform } = batchHarness();
  const observers = { A: readers(), B: readers() };
  let current = initial;
  try {
    for (const turn of [[], ...trace]) {
      for (const action of typeof turn === "string" ? [turn] : turn) {
        current = required(current.next.get(action));
        const command = perform(action);
        if (command) {
          // oxlint-disable-next-line no-await-in-loop -- Commands deliver asynchronously.
          await command;
        } else if (typeof turn !== "string") {
          // Grouped publications must run without even a microtask between them.
          assert.equal(required(calls[0]).aborted, current.value.aborted);
        }
      }
      for (const k of keys) {
        observers[k].probe(scope, k);
      }
      // oxlint-disable-next-line no-await-in-loop -- Check all existing readers after each action.
      await tick();
      assert.equal(calls.length, 1);
      assert.equal(required(calls[0]).aborted, current.value.aborted);
      for (const k of keys) {
        observers[k].verify(k, current.value[k]);
      }
    }
  } catch (cause) {
    throw new Error(trace.join(" → "), { cause });
  } finally {
    scope.dispose();
  }
}
