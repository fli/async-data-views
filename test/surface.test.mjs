import assert from "node:assert/strict";
import { test } from "node:test";
import * as api from "async-data-views";
import * as react from "async-data-views/react";
import * as next from "async-data-views/next";
import { createElement as h, useLayoutEffect, act } from "react";
import {
  course,
  createCourse,
  lesson,
  open,
  renameCourse,
  makeCourseSnapshot,
  moveLesson,
  useCourseEditor,
} from "./course.ts";
import { render } from "./dom.ts";

void test("only canonical package exports and entry points resolve", async () => {
  assert.deepEqual(Object.keys(api).toSorted(), [
    "ScopeUnavailableError",
    "createResourceSnapshot",
    "createScope",
    "defineCommand",
    "defineDerivedResource",
    "definePaginatedResource",
    "defineResource",
    "defineSchema",
    "executeCommand",
    "recoverOperation",
  ]);
  assert.deepEqual(Object.keys(react).toSorted(), [
    "ViewBoundary",
    "useResourceView",
    "useViewSnapshot",
  ]);
  assert.deepEqual(Object.keys(next), ["readForClient"]);
  for (const path of [
    "async-data-views/dist/model.js",
    "async-data-views/observe",
    "async-data-views/dist/scope.js",
    "async-data-views/dist/index.js",
  ]) {
    await assert.rejects(import(path), {
      code: "ERR_PACKAGE_PATH_NOT_EXPORTED",
    });
  }
  assert.deepEqual(Object.keys(course), ["bind"]);
  assert.deepEqual(Object.keys(renameCourse), ["bind"]);
});

void test("invalid JavaScript calls cannot escape the write checks", async () => {
  let count = 0;
  async function send() {
    count++;
    return { status: "rejected", reason: "conflict", snapshots: [] };
  }
  const scope = open({
    async read(id) {
      return makeCourseSnapshot(id, "1", "Intro");
    },
    send,
  });
  let chosen;
  function Screen() {
    const editor = useCourseEditor(scope, "A");
    useLayoutEffect(() => {
      chosen = editor;
    });
    return editor.snapshot.data.title;
  }
  await render(h(Screen));
  const { snapshot, view } = chosen;
  assert.deepEqual(Object.keys(scope), ["dispose"]);
  assert.equal(scope.execute, undefined);
  assert.deepEqual(Object.keys(view).toSorted(), [
    "matchesRequestedKey",
    "update",
    "updateState",
  ]);
  assert.deepEqual(Object.keys(snapshot).toSorted(), ["data", "key"]);
  assert.equal(view.selected, undefined);
  assert.equal(view.loadMore, undefined);
  assert.equal(view.refresh, undefined);
  assert.equal(snapshot.execute, undefined);
  assert.ok(Object.isFrozen(snapshot));
  assert.ok(Object.isFrozen(snapshot.data));
  const valid = {
    target: snapshot,
    command: renameCourse,
    input: { title: "edit" },
  };
  for (const altered of [
    { target: "route-id" },
    { target: scope },
    { target: view },
    { target: { ...snapshot } },
    { target: { ...snapshot, key: "B" } },
    { input: { title: "edit", courseId: "B" } },
    { operationId: "forged" },
    { revision: "99" },
    { scope },
    { extra: true },
    { command: course },
    { command: { ...renameCourse } },
    { target: null },
  ]) {
    assert.equal(
      (await api.executeCommand({ ...valid, ...altered })).status,
      "not-started",
    );
  }
  assert.equal(
    (await api.recoverOperation({ recoveryToken: { operationId: "forged" } }))
      .status,
    "not-started",
  );
  assert.equal(count, 0);
  assert.throws(() => view.update({ type: "extend" }));
  assert.throws(() => view.update({ type: "reconcile" }));
  assert.throws(() => view.update({ type: "refresh", target: "B" }));
  assert.throws(() => view.update({ type: "load-more", continuation: {} }));
  assert.throws(() =>
    course.bind({ maxBatchSize: 1, read: send, readMany: send }),
  );
  assert.throws(() => course.bind({ maxBatchSize: 0, read: send }));
  assert.throws(() => renameCourse.bind({ execute: send, read: send }));
  assert.throws(() => course.bind(send));
  assert.throws(() =>
    api.createScope({
      scopeKey: "viewer",
      bindings: [{ status: "command", definition: renameCourse }],
    }),
  );
  await render(null);
  scope.dispose();
});
void test("a command confirmation cannot be reused for another kind of write", async () => {
  let renameCount = 0;
  const scope = api.createScope({
    scopeKey: "viewer",
    bindings: [
      course.bind({
        maxBatchSize: 1,
        read: async () => [makeCourseSnapshot("A", "1", "Intro")],
      }),
      moveLesson.bind({
        execute: async () => ({
          status: "committed",
          output: "moved",
          snapshots: [makeCourseSnapshot("A", "2", "moved", "2")],
        }),
      }),
      renameCourse.bind({
        execute: async () => {
          renameCount++;
          return { status: "committed", output: "renamed", snapshots: [] };
        },
      }),
    ],
  });
  let chosen, result;
  function Screen() {
    const { snapshot } = useCourseEditor(scope, "A");
    useLayoutEffect(() => {
      chosen = snapshot;
    });
    return snapshot.data.title;
  }
  await render(h(Screen));
  await act(async () => {
    result = await api.executeCommand({
      target: chosen,
      command: moveLesson,
      input: "B",
    });
  });
  assert.equal(result.status, "committed");
  assert.notEqual(result.confirmedTarget, null);
  assert.equal(
    (
      await api.executeCommand({
        command: renameCourse,
        target: result.confirmedTarget,
        input: { title: "ignored" },
      })
    ).status,
    "not-started",
  );
  assert.equal(renameCount, 0);
  await render(null);
  scope.dispose();
});
void test("foreign, duplicate, wrong-key and incomplete results fail with either transport size", async () => {
  for (const maxBatchSize of [1, 40]) {
    for (const reply of [
      [],
      [
        makeCourseSnapshot("A", "1", "one"),
        makeCourseSnapshot("A", "1", "two"),
      ],
      [makeCourseSnapshot("B", "1", "one")],
      [
        api.createResourceSnapshot({
          resource: lesson,
          key: "A",
          revision: "1",
          rawData: { title: "X", structure: "1" },
        }),
      ],
      [{ key: "A", revision: "1", rawData: "fake" }],
    ]) {
      const scope = api.createScope({
        scopeKey: "teacher",
        bindings: [course.bind({ maxBatchSize, read: async () => reply })],
      });
      await assert.rejects(
        next.readForClient({ scope, resource: course, key: "A" }),
      );
      scope.dispose();
    }
  }
});

void test("a committed write with an unusable response has no recovery token", async () => {
  for (const response of [
    { status: "committed", output: "wrong-type", snapshots: [] },
    { status: "committed", output: 1, snapshots: [{}] },
    {
      status: "committed-with-unusable-response",
      reason: new Error("Cannot read response"),
      snapshots: [],
    },
  ]) {
    let calls = 0;
    const scope = api.createScope({
      scopeKey: "viewer",
      bindings: [
        createCourse.bind({
          execute: async () => {
            calls++;
            return response;
          },
          recover: async () => {
            throw new Error("Unexpected recovery");
          },
        }),
      ],
    });
    const result = await api.executeCommand({
      command: createCourse,
      target: scope,
      input: { title: "Intro" },
    });
    assert.equal(result.status, "committed-with-unusable-response");
    assert.deepEqual(Object.keys(result).toSorted(), [
      "operationId",
      "reason",
      "status",
    ]);
    assert.equal(calls, 1);
    scope.dispose();
  }
});

void test("cloned bindings, duplicate declarations and foreign sources cannot replace a registered resource", async () => {
  const binding = course.bind({
    maxBatchSize: 1,
    read: async ({ keys: [key] }) => [makeCourseSnapshot(key, "1", "ok")],
  });
  for (const bindings of [[{ ...binding }], [binding, binding]]) {
    assert.throws(() => api.createScope({ scopeKey: "viewer", bindings }));
  }
  const impostor = api
    .defineResource({
      id: "course",
      keySchema: api.defineSchema({ parse: String }),
      rawDataSchema: api.defineSchema({ parse: String }),
      compareRevisions: (a, b) => Number(a) - Number(b),
    })
    .decode(String);
  const foreign = api.createResourceSnapshot({
    resource: impostor,
    key: "A",
    revision: "2",
    rawData: "wrong",
  });
  let publish;
  const scope = api.createScope({
    scopeKey: "viewer",
    bindings: [binding],
    sources: [
      (options) => {
        publish = options.publish;
        return () => {};
      },
    ],
  });
  assert.throws(() => publish(foreign), TypeError);
  await assert.rejects(
    next.readForClient({ scope, resource: impostor, key: "A" }),
    TypeError,
  );
  const data = await next.readForClient({ scope, resource: course, key: "A" });
  assert.equal(data.snapshots[0].rawData.title, "ok");
  scope.dispose();
  assert.doesNotThrow(() => publish(foreign));
});
void test("raw data must be JSON even when decoded values include bigint", () => {
  for (const rawData of [
    1n,
    { title: "A", structure: 2n },
    { value: undefined },
    NaN,
  ]) {
    assert.throws(
      () =>
        api.createResourceSnapshot({
          resource: course,
          key: "A",
          revision: "1",
          rawData,
        }),
      TypeError,
    );
  }
});

void test("malformed decoded pages fail before issuing a continuation", async () => {
  const schema = api.defineSchema({ parse: String });
  for (const value of [
    null,
    { items: [] },
    { items: 3, nextCursor: null },
    { items: [], nextCursor: 9n },
  ]) {
    const page = api
      .defineResource({
        id: "page",
        keySchema: schema,
        rawDataSchema: schema,
        compareRevisions: () => 0,
      })
      .decode(() => value);
    const resource = api.definePaginatedResource({
      id: "list",
      keySchema: schema,
      page,
      getPageKey: () => "A",
    });
    const scope = api.createScope({
      scopeKey: "viewer",
      bindings: [
        page.bind({
          maxBatchSize: 1,
          async read() {
            return [
              api.createResourceSnapshot({
                resource: page,
                key: "A",
                revision: "1",
                rawData: "A",
              }),
            ];
          },
        }),
      ],
    });
    await assert.rejects(
      next.readForClient({ scope, resource, key: "A" }),
      TypeError,
    );
    scope.dispose();
  }
});
