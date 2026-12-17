import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement, useLayoutEffect } from "react";
import {
  createScope,
  defineCommand,
  executeCommand,
  recoverOperation,
  type CommandOperation,
  type CommandResponse,
  type ConfirmedTarget,
  type ViewSnapshot,
} from "async-data-views";
import { useResourceView, useViewSnapshot } from "async-data-views/react";
import { render } from "./dom.ts";
import { number, required, string, tick, Slot } from "./fixtures.ts";
import { label, bindLabel, labelSnapshot } from "./label.ts";

interface Move {
  readonly lessonId: string;
  readonly moduleId: string;
  readonly expectedRevision: number;
}
const moveLesson = defineCommand({
  id: "outline.moveLesson",
  target: label,
  inputSchema: string,
  outputSchema: number,
}).prepare(({ target, input }) => ({
  lessonId: target.key,
  moduleId: input,
  expectedRevision: Number(target.revision),
}));

type Target = ViewSnapshot<typeof label> | ConfirmedTarget<typeof moveLesson>;
type Send = (request: {
  readonly payload: Move;
  readonly operationId: string;
}) => Promise<CommandResponse<number>>;

async function lessonRow(handler: {
  readonly execute: Send;
  readonly recover: Send;
}) {
  const scope = createScope({
    scopeKey: "course-editor",
    bindings: [bindLabel(async () => "A"), moveLesson.bind(handler)],
  });
  const mounted = new Slot<ViewSnapshot<typeof label>>();
  function Lesson() {
    const view = useResourceView({ scope, resource: label, key: "intro" });
    const snapshot = useViewSnapshot({ view });
    useLayoutEffect(() => {
      mounted.current = snapshot;
    });
    return snapshot.data;
  }
  await render(createElement(Lesson));
  const pending: string[] = [];
  let confirmed: Target = mounted.current;
  let previousSave = Promise.resolve(1);
  let retry: (() => void) | undefined;
  async function confirm(
    operation: CommandOperation<typeof moveLesson>,
  ): Promise<number> {
    const result = await operation;
    if (result.status === "committed" && result.confirmedTarget) {
      confirmed = result.confirmedTarget;
      return result.output;
    }
    if (result.status === "unknown" && result.recoveryToken) {
      const retryClick = Promise.withResolvers<void>();
      retry = retryClick.resolve;
      await retryClick.promise;
      retry = undefined;
      return confirm(recoverOperation({ recoveryToken: result.recoveryToken }));
    }
    throw new Error("Outline needs attention", { cause: result });
  }
  return {
    get visibleModule() {
      return pending.at(-1) ?? confirmed.data;
    },
    get retryEarlierMove() {
      return retry;
    },
    drop(moduleId: string) {
      pending.push(moduleId);
      previousSave = previousSave.then(async () => {
        const operation = executeCommand({
          command: moveLesson,
          target: confirmed,
          input: moduleId,
        });
        const revision = await confirm(operation);
        pending.shift();
        return revision;
      });
      return previousSave;
    },
    dispose: () => {
      scope.dispose();
    },
  };
}

function moveServer() {
  const requests: { operationId: string; move: Move }[] = [];
  const receipts = new Map<string, number>();
  let savedLesson = { moduleId: "A", revision: 1 };
  function apply(move: Move, operationId: string): CommandResponse<number> {
    requests.push({ operationId, move });
    const saved = receipts.get(operationId);
    if (saved !== undefined) {
      return {
        status: "committed",
        output: saved,
        snapshots: [labelSnapshot(move.lessonId, saved, move.moduleId)],
      };
    }
    if (move.expectedRevision !== savedLesson.revision) {
      return {
        status: "rejected",
        reason: "Stale outline revision",
        snapshots: [],
      };
    }
    savedLesson = {
      moduleId: move.moduleId,
      revision: savedLesson.revision + 1,
    };
    receipts.set(operationId, savedLesson.revision);
    return {
      status: "committed",
      output: savedLesson.revision,
      snapshots: [
        labelSnapshot(move.lessonId, savedLesson.revision, move.moduleId),
      ],
    };
  }

  return {
    requests,
    apply,
    get lesson() {
      return savedLesson;
    },
  };
}

void test("a second drop stays visible and queued while the first move is recovered", async (t) => {
  const server = moveServer();
  const { requests, apply } = server;
  const firstReply = Promise.withResolvers<never>();
  const recoveryReply = Promise.withResolvers<void>();
  const secondReply = Promise.withResolvers<void>();
  const row = await lessonRow({
    async execute({ payload: move, operationId }) {
      const reply = apply(move, operationId);
      if (move.moduleId === "B") {
        return firstReply.promise;
      }
      await secondReply.promise;
      return reply;
    },
    async recover({ payload: move, operationId }) {
      const reply = apply(move, operationId);
      await recoveryReply.promise;
      return reply;
    },
  });
  t.after(row.dispose);

  const firstSave = row.drop("B");
  assert.equal(row.visibleModule, "B");
  await tick();
  const first = required(requests[0]);
  assert.deepEqual(first.move, {
    lessonId: "intro",
    moduleId: "B",
    expectedRevision: 1,
  });
  assert.deepEqual(server.lesson, { moduleId: "B", revision: 2 });

  const secondSave = row.drop("C");
  assert.equal(row.visibleModule, "C");
  await render(null);
  firstReply.reject(new Error("Reply lost after commit"));
  await tick();
  assert.equal(requests.length, 1);
  assert.equal(row.visibleModule, "C");

  required(row.retryEarlierMove)();
  await tick();
  assert.deepEqual(requests, [first, first]);
  assert.deepEqual(server.lesson, { moduleId: "B", revision: 2 });
  assert.equal(row.visibleModule, "C");

  recoveryReply.resolve();
  assert.equal(await firstSave, 2);
  assert.equal(row.visibleModule, "C");
  await tick();
  const second = required(requests[2]);
  assert.equal(requests.length, 3);
  assert.notEqual(second.operationId, first.operationId);
  assert.deepEqual(second.move, {
    lessonId: "intro",
    moduleId: "C",
    expectedRevision: 2,
  });

  secondReply.resolve();
  assert.equal(await secondSave, 3);
  assert.equal(row.visibleModule, "C");
  assert.deepEqual(server.lesson, { moduleId: "C", revision: 3 });
});
