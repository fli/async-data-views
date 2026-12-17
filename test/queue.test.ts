import { test } from "node:test";
import assert from "node:assert/strict";
import { useLayoutEffect, createElement as h, act } from "react";
import {
  createScope,
  executeCommand,
  recoverOperation,
  type CommandResponse,
  type ViewSnapshot,
  type ResourceSnapshot,
} from "async-data-views";
import { render, container } from "./dom.ts";
import { Slot, tick, required } from "./fixtures.ts";
import {
  course,
  moveLesson,
  createCourse,
  useCourseEditor,
  makeCourseSnapshot,
} from "./course.ts";

function queue() {
  const pending = Promise.withResolvers<CommandResponse<string>>();
  const recovered = Promise.withResolvers<CommandResponse<string>>();
  const calls: {
    id: string;
    payload: {
      readonly courseId: string;
      readonly destination: string;
      readonly expectedStructure: string;
    };
  }[] = [];
  let reads = 0;
  const scope = createScope({
    scopeKey: "viewer",
    bindings: [
      course.bind({
        maxBatchSize: 1,
        read: async ({ keys: [id] }) => {
          reads++;
          return [makeCourseSnapshot(id, "90", "A", "9")];
        },
      }),
      moveLesson.bind({
        async execute({ operationId, payload }) {
          calls.push({ id: operationId, payload });
          if (payload.destination === "B") {
            return pending.promise;
          }
          return {
            status: "committed",
            output: "C",
            snapshots: [makeCourseSnapshot(payload.courseId, "103", "C", "11")],
          };
        },
        async recover({ operationId, payload }) {
          calls.push({ id: operationId, payload });
          return recovered.promise;
        },
      }),
    ],
  });
  const current = new Slot<ViewSnapshot<typeof course>>();
  function Owner() {
    const { snapshot } = useCourseEditor(scope, "course-A");
    useLayoutEffect(() => {
      current.current = snapshot;
    });
    return snapshot.data.title;
  }
  return {
    scope,
    pending,
    recovered,
    calls,
    Owner,
    current,
    get reads() {
      return reads;
    },
  };
}

void test("two queued drops share one command shape while a lost response reuses the operation", async () => {
  const editor = queue();
  const { scope, pending, recovered, calls, Owner, current } = editor;
  await render(h(Owner));
  const start = current.current;
  const initial = executeCommand({
    command: moveLesson,
    target: start,
    input: "B",
  });
  await tick();
  assert.equal(calls.length, 1);
  const original = required(calls[0]);
  assert.deepEqual(original.payload, {
    courseId: "course-A",
    destination: "B",
    expectedStructure: "9",
  });
  await render(null);
  pending.reject(new Error("Lost reply"));
  const missing = await initial;
  assert.equal(missing.status, "unknown");
  assert.ok(missing.recoveryToken);
  const first = recoverOperation({ recoveryToken: missing.recoveryToken });
  const again = recoverOperation({ recoveryToken: missing.recoveryToken });
  assert.equal(first, again);
  await tick();
  assert.equal(calls.length, 2);
  assert.equal(original.id, required(calls[1]).id);
  assert.equal(original.payload, required(calls[1]).payload);
  assert.ok(Object.isFrozen(original.payload));
  recovered.resolve({
    status: "committed",
    output: "B",
    snapshots: [makeCourseSnapshot("course-A", "99", "B", "10")],
  });
  const result = await first;
  assert.equal(result.status, "committed");
  assert.ok(result.confirmedTarget);
  assert.equal(result.confirmedTarget.data.structure, 10n);
  const last = await executeCommand({
    command: moveLesson,
    target: result.confirmedTarget,
    input: "C",
  });
  assert.equal(last.status, "committed");
  assert.equal(calls.length, 3);
  assert.notEqual(original.id, required(calls[2]).id);
  assert.deepEqual(required(calls[2]).payload, {
    courseId: "course-A",
    destination: "C",
    expectedStructure: "10",
  });
  assert.equal(
    first,
    recoverOperation({ recoveryToken: missing.recoveryToken }),
  );
  await render(h(Owner));
  assert.equal(container.textContent, "C");
  assert.equal(editor.reads, 1);
  await render(null);
  scope.dispose();
  assert.equal(
    (
      await executeCommand({
        command: moveLesson,
        target: result.confirmedTarget,
        input: "D",
      })
    ).status,
    "not-started",
  );
  assert.equal(calls.length, 3);
});

void test("a newer background version cannot become an implicit base for the queue", async () => {
  const reply = Promise.withResolvers<CommandResponse<string>>();
  const publish = new Slot<(row: ResourceSnapshot) => void>();
  const scope = createScope({
    scopeKey: "viewer",
    bindings: [
      course.bind({
        maxBatchSize: 1,
        read: async ({ keys: [id] }) => [
          makeCourseSnapshot(id, "1", "original", "1"),
        ],
      }),
      moveLesson.bind({ execute: async () => reply.promise }),
    ],
    sources: [
      (source) => {
        publish.current = source.publish;
        return () => {};
      },
    ],
  });
  const current = new Slot<ViewSnapshot<typeof course>>();
  function Owner() {
    const { snapshot } = useCourseEditor(scope, "course-A");
    useLayoutEffect(() => {
      current.current = snapshot;
    });
    return snapshot.data.title;
  }
  await render(h(Owner));
  const write = executeCommand({
    command: moveLesson,
    target: current.current,
    input: "B",
  });
  await act(async () => {
    publish.current(makeCourseSnapshot("course-A", "3", "C", "3"));
    await tick();
  });
  assert.equal(container.textContent, "C");
  reply.resolve({
    status: "committed",
    output: "B",
    snapshots: [makeCourseSnapshot("course-A", "2", "B", "2")],
  });
  const result = await write;
  assert.equal(result.status, "committed");
  assert.equal(result.confirmedTarget, null);
  assert.equal(container.textContent, "C");
  await render(null);
  scope.dispose();
});

void test("a second lost reply keeps one token and never replays execution", async () => {
  let executions = 0;
  const attempts: unknown[] = [];
  const scope = createScope({
    scopeKey: "viewer",
    bindings: [
      createCourse.bind({
        async execute(request) {
          attempts.push(request);
          executions++;
          throw new Error("lost response");
        },
        async recover(request) {
          attempts.push(request);
          return attempts.length === 2
            ? { status: "unknown", reason: "still waiting", snapshots: [] }
            : { status: "committed", output: 42, snapshots: [] };
        },
      }),
    ],
  });
  const request = await executeCommand({
    command: createCourse,
    target: scope,
    input: { title: "course" },
  });
  assert.equal(request.status, "unknown");
  assert.ok(request.recoveryToken);
  const { recoveryToken } = request;
  const checking = recoverOperation({ recoveryToken });
  assert.equal(checking, recoverOperation({ recoveryToken }));
  const pending = await checking;
  assert.equal(pending.status, "unknown");
  assert.equal(pending.recoveryToken, recoveryToken);
  const confirmed = recoverOperation({ recoveryToken });
  assert.notEqual(confirmed, checking);
  assert.deepEqual(await confirmed, {
    status: "committed",
    operationId: request.operationId,
    output: 42,
    confirmedTarget: null,
  });
  assert.equal(recoverOperation({ recoveryToken }), confirmed);
  assert.equal(executions, 1);
  assert.equal(attempts.length, 3);
  assert.equal(attempts[0], attempts[1]);
  assert.equal(attempts[1], attempts[2]);
  scope.dispose();
  assert.deepEqual(await recoverOperation({ recoveryToken }), {
    status: "not-started",
    reason: "closed",
  });
});

for (const when of ["before", "after"]) {
  void test(`closing a scope ${when} dispatch preserves whether the write started`, async () => {
    let calls = 0;
    const pending = Promise.withResolvers<never>();
    const scope = createScope({
      scopeKey: "viewer",
      bindings: [
        createCourse.bind({
          async execute({ signal }) {
            calls++;
            signal.addEventListener(
              "abort",
              () => {
                pending.reject(signal.reason);
              },
              { once: true },
            );
            return pending.promise;
          },
          async recover() {
            throw new Error("Unexpected recovery");
          },
        }),
      ],
    });
    const operation = executeCommand({
      command: createCourse,
      target: scope,
      input: { title: "course" },
    });
    if (when === "after") {
      await tick();
    }
    scope.dispose();
    const result = await operation;
    if (when === "before") {
      assert.equal(calls, 0);
      assert.deepEqual(result, { status: "not-started", reason: "closed" });
    } else {
      assert.equal(calls, 1);
      assert.equal(result.status, "unknown");
      assert.equal(result.recoveryToken, null);
    }
  });
}
