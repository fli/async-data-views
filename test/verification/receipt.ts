import assert from "node:assert/strict";
import {
  createScope,
  defineCommand,
  executeCommand,
  recoverOperation,
  ScopeUnavailableError,
  type CommandResponse,
  type CommandResult,
  type RecoveryToken,
} from "async-data-views";
import { number, required, serverValues, string, tick } from "../fixtures.ts";
import { readScore, score, scoreSnapshot, scoreSource } from "../score.ts";
import type { Facts, State } from "./graph.ts";

const write = defineCommand({
  id: "write",
  target: "scope",
  inputSchema: string,
  outputSchema: number,
}).prepare(({ input }) => input);

export function receiptState({ phase, closed, token, version }: Facts) {
  assert.ok(typeof phase === "string" && typeof closed === "boolean");
  assert.ok(typeof token === "boolean" && typeof version === "number");
  return { phase, closed, token, version } as const;
}

type Receipt = ReturnType<typeof receiptState>;
type Result = CommandResult<typeof write>;

function provider() {
  const calls: { id: string; payload: string; kind: string }[] = [];
  let reply = Promise.withResolvers<CommandResponse<number>>();
  const binding = write.bind({
    execute({ operationId, payload }) {
      calls.push({ kind: "execute", id: operationId, payload });
      return reply.promise;
    },
    recover({ operationId, payload }) {
      calls.push({ kind: "recover", id: operationId, payload });
      return reply.promise;
    },
  });
  function answer(action: string) {
    const snapshots = [scoreSnapshot("A", 2)];
    const reason = new Error("No receipt");
    switch (action) {
      case "Uncertain(FALSE)":
        reply.reject(reason);
        break;
      case "Uncertain(TRUE)":
        reply.resolve({ status: "unknown", reason, snapshots });
        break;
      case "Confirm(TRUE,TRUE)":
      case "Confirm(TRUE,FALSE)":
      case "Confirm(FALSE,TRUE)":
      case "Confirm(FALSE,FALSE)":
        reply.resolve({
          status: "committed",
          output: action.startsWith("Confirm(TRUE,") ? 2 : NaN,
          snapshots: action.endsWith(",TRUE)") ? snapshots : [],
        });
        break;
      case "Reject":
        reply.resolve({ status: "rejected", reason, snapshots: [] });
        break;
      default:
        assert.fail(action);
    }
    reply = Promise.withResolvers<CommandResponse<number>>();
  }
  return { binding, answer, calls };
}

function receiptScope() {
  const { binding, answer, calls } = provider();
  const source = scoreSource();
  const scope = createScope({
    scopeKey: "viewer",
    sources: [source.connect],
    bindings: [
      binding,
      score.bind({
        maxBatchSize: 1,
        async read() {
          throw new Error("Unexpected read");
        },
      }),
    ],
  });
  source.publish("A", 1);
  return { scope, source, calls, answer };
}

function client() {
  const { scope, source, calls, answer } = receiptScope();
  let token: RecoveryToken<typeof write> | undefined;
  const earlier = new Set<Result>();
  let result: Result | undefined;
  let operation = executeCommand({ command: write, target: scope, input: "A" });
  const observe = () => {
    result = undefined;
    void operation.then((value) => {
      result = value;
    });
  };
  observe();
  let attempts = 1;
  async function perform(action: string, before: Receipt) {
    switch (action) {
      // The server effect alone conveys no evidence.
      case "Start":
      case "Apply":
        return;
      case "Publish":
        source.publish("A", 2);
        return;
      case "Dispose":
        scope.dispose();
        return;
      case "Recover": {
        const next = recoverOperation({ recoveryToken: required(token) });
        if (before.closed) {
          assert.deepEqual(await Promise.race([next, tick()]), {
            status: "not-started",
            reason: "closed",
          });
        } else if (before.phase === "unknown") {
          assert.notEqual(next, operation);
          assert.equal(
            recoverOperation({ recoveryToken: required(token) }),
            next,
          );
          earlier.add(required(result));
          attempts++;
          operation = next;
          observe();
        } else {
          assert.equal(next, operation);
        }
        return;
      }
      default:
        answer(action);
    }
  }

  async function verify({ phase, closed, version, token: issued }: Receipt) {
    const id = required(calls[0]).id;
    for (const prior of earlier) {
      assert.equal(prior.status, "unknown", "Recovery rewrote a past result");
      assert.equal(prior.operationId, id);
      assert.equal(prior.recoveryToken, token);
    }
    assert.equal(calls.length, attempts);
    assert.deepEqual(calls.at(-1), {
      kind: attempts === 1 ? "execute" : "recover",
      id,
      payload: "A",
    });
    if (phase === "execute" || phase === "recover") {
      assert.equal(result, undefined);
    } else {
      assert.ok(result && result.status !== "not-started");
      assert.equal(result.status, phase);
      assert.equal(result.operationId, id);
      if (result.status === "committed") {
        assert.equal(result.output, 2);
        assert.equal(result.confirmedTarget, null);
      }
      if (result.status === "unknown" && !closed) {
        token ??= required(result.recoveryToken);
        assert.equal(result.recoveryToken, token);
      }
    }
    assert.equal(Boolean(token), issued);
    if (closed) {
      await assert.rejects(readScore(scope, "A"), ScopeUnavailableError);
    } else {
      assert.deepEqual(serverValues(await readScore(scope, "A")), [version]);
    }
  }

  return { scope, perform, verify };
}

export async function replayReceipt(
  initial: State<Receipt>,
  trace: readonly string[],
) {
  const { scope, perform, verify } = client();
  let current = initial;
  try {
    for (const action of ["Start", ...trace]) {
      // oxlint-disable-next-line no-await-in-loop -- Each command action depends on the previous receipt.
      await perform(action, current.value);
      if (action !== "Start") {
        current = required(current.next.get(action));
      }
      // oxlint-disable-next-line no-await-in-loop -- Never await an unresolved provider request.
      await tick();
      // oxlint-disable-next-line no-await-in-loop -- Observe receipt and data together before the next action.
      await verify(current.value);
    }
  } catch (cause) {
    throw new Error(trace.join(" → "), { cause });
  } finally {
    scope.dispose();
  }
}
