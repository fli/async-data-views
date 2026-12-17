import assert from "node:assert/strict";
import { test } from "node:test";
import * as React from "react";
import {
  Suspense,
  act,
  createElement as h,
  use,
  useLayoutEffect,
  useOptimistic,
  useTransition,
} from "react";
import {
  createScope,
  executeCommand,
  type ResourceSnapshot,
  type CommandResponse,
  type ViewSnapshot,
  type ServerData,
} from "async-data-views";
import {
  useViewSnapshot,
  useResourceView,
  type ResourceView,
  type ViewUpdateResult,
} from "async-data-views/react";
import { readForClient } from "async-data-views/next";
import { render, serverHTML, hydrate, container } from "./dom.ts";
import { Slot, tick } from "./fixtures.ts";
import {
  open,
  course,
  renameCourse,
  makeCourseSnapshot,
  useCourseEditor,
} from "./course.ts";

void test("server data retains the revision without any browser transport", async () => {
  const server = open({
    async read(id) {
      return makeCourseSnapshot(id, "42", "Ready", "37");
    },
    async send() {
      throw new Error();
    },
  });
  const serverData = await readForClient({
    scope: server,
    resource: course,
    key: "a",
  });
  const writes: unknown[] = [];
  let reads = 0;
  const client = open({
    async read() {
      reads++;
      throw new Error("unexpected request");
    },
    async send({ payload }) {
      writes.push(payload);
      return { status: "rejected", reason: "conflict", snapshots: [] };
    },
  });
  const current = new Slot<ViewSnapshot<typeof course>>();
  function Owner({
    ssr,
    data,
  }: {
    readonly ssr: boolean;
    readonly data: ServerData<typeof course>;
  }) {
    const view = useResourceView({
      scope: ssr ? server : client,
      resource: course,
      key: "a",
      serverData: data,
    });
    const snapshot = useViewSnapshot({ view });
    useLayoutEffect(() => {
      current.current = snapshot;
    });
    return h("span", null, snapshot.data.title + " " + snapshot.data.structure);
  }
  container.innerHTML = await serverHTML(
    h(Owner, { ssr: true, data: serverData }),
  );
  const original = container.querySelector("span");
  assert.ok(original);
  server.dispose();
  const decoded: unknown = JSON.parse(JSON.stringify(serverData));
  assert.deepStrictEqual(decoded, serverData);
  assert.deepEqual(await hydrate(h(Owner, { ssr: false, data: decoded })), []);
  assert.equal(original, container.querySelector("span"));
  assert.equal(container.textContent, "Ready 37");
  await act(async () => {
    await executeCommand({
      command: renameCourse,
      target: current.current,
      input: { title: "done" },
    });
  });
  assert.deepEqual(writes, [
    { courseId: "a", title: "done", expectedRevision: "42" },
  ]);
  assert.equal(reads, 0);
  await render(null);
  client.dispose();
});

void test(
  "a child that is hidden by React cannot edit the row",
  { skip: !Object.hasOwn(React, "Activity") },
  async () => {
    let writes = 0;
    const scope = open({
      async read(id) {
        return makeCourseSnapshot(id, "1", "Intro");
      },
      async send() {
        writes++;
        return { status: "rejected", reason: "bad", snapshots: [] };
      },
    });
    const current = new Slot<ViewSnapshot<typeof course>>();
    function Child({ view }: { readonly view: ResourceView<typeof course> }) {
      const snapshot = useViewSnapshot({ view });
      useLayoutEffect(() => {
        current.current = snapshot;
      });
      return h("b", null, snapshot.data.title);
    }
    function Owner({ visible }: { readonly visible: boolean }) {
      const view = useResourceView({ scope, resource: course, key: "A" });
      return h(React.Activity, {
        mode: visible ? "visible" : "hidden",
        children: h(Child, { view }),
      });
    }
    await render(h(Owner, { visible: true }));
    const original = current.current;
    await render(h(Owner, { visible: false }));
    assert.equal(
      (
        await executeCommand({
          command: renameCourse,
          target: original,
          input: { title: "hidden" },
        })
      ).status,
      "not-started",
    );
    await render(h(Owner, { visible: true }));
    assert.equal(
      (
        await executeCommand({
          command: renameCourse,
          target: current.current,
          input: { title: "current" },
        })
      ).status,
      "rejected",
    );
    assert.equal(writes, 1);
    await render(null);
    scope.dispose();
  },
);

void test("a suspended replacement has no permission until it commits", async () => {
  const gate = Promise.withResolvers<void>();
  const writes: unknown[] = [];
  const push = new Slot<(row: ResourceSnapshot) => void>();
  const scope = open({
    listen: (send) => {
      push.current = send;
    },
    async read(id) {
      return makeCourseSnapshot(id, "1", "Before");
    },
    async send({ payload }) {
      writes.push(payload);
      return { status: "rejected", reason: "conflict", snapshots: [] };
    },
  });
  const current = new Slot<ViewSnapshot<typeof course>>();
  const attempts: ViewSnapshot<typeof course>[] = [];
  function Child({ view }: { readonly view: ResourceView<typeof course> }) {
    const snapshot = useViewSnapshot({ view });
    useLayoutEffect(() => {
      current.current = snapshot;
    });
    assert.equal(view.matchesRequestedKey, true);
    if (snapshot.data.title === "After") {
      attempts.push(snapshot);
      use(gate.promise);
    }
    return snapshot.data.title;
  }
  function Screen() {
    const view = useResourceView({ scope, resource: course, key: "A" });
    return h(Suspense, { fallback: "hold" }, h(Child, { view }));
  }
  await render(h(Screen));
  const first = current.current;
  await act(async () => {
    push.current(makeCourseSnapshot("A", "2", "After"));
    await tick();
  });
  assert.equal(container.textContent, "Before");
  const pending = attempts.at(-1);
  assert.ok(pending);
  assert.equal(
    (
      await executeCommand({
        command: renameCourse,
        target: pending,
        input: { title: "not committed" },
      })
    ).status,
    "not-started",
  );
  assert.equal(
    (
      await executeCommand({
        command: renameCourse,
        target: first,
        input: { title: "still editing" },
      })
    ).status,
    "rejected",
  );
  await act(async () => {
    gate.resolve();
    await tick();
  });
  assert.equal(container.textContent, "After");
  assert.equal(
    (
      await executeCommand({
        command: renameCourse,
        target: first,
        input: { title: "old" },
      })
    ).status,
    "not-started",
  );
  assert.deepEqual(writes, [
    { courseId: "A", expectedRevision: "1", title: "still editing" },
  ]);
  await render(null);
  scope.dispose();
});

void test("an operation can commit before React displays its data", async () => {
  const reply = Promise.withResolvers<CommandResponse<string>>();
  const gate = Promise.withResolvers<void>();
  let reads = 0;
  const scope = createScope({
    scopeKey: "viewer",
    bindings: [
      course.bind({
        maxBatchSize: 1,
        read: async ({ keys: [id] }) => {
          reads++;
          return [makeCourseSnapshot(id, "1", "A")];
        },
      }),
      renameCourse.bind({ execute: async () => reply.promise }),
    ],
  });
  const dispatch = new Slot<() => void>();
  const commits: string[] = [];
  const viewResult = new Slot<ViewUpdateResult>();
  const commandStatus = new Slot<string>();
  function Screen() {
    const { view, snapshot } = useCourseEditor(scope, "one");
    const [shown, optimistic] = useOptimistic(snapshot.data.title);
    const [pending, start] = useTransition();
    useLayoutEffect(() => {
      commits.push(shown);
      dispatch.current = () => {
        start(async () => {
          optimistic("B");
          const operation = executeCommand({
            command: renameCourse,
            target: snapshot,
            input: { title: "B" },
          });
          viewResult.current = await view.update({
            type: "wait-for-data",
            after: operation,
          });
          commandStatus.current = (await operation).status;
        });
      };
    });
    if (snapshot.data.title === "B") {
      use(gate.promise);
    }
    return pending ? shown + " saving" : shown;
  }
  await render(h(Screen));
  commits.length = 0;
  await act(async () => {
    dispatch.current();
  });
  assert.equal(container.textContent, "B saving");
  await act(async () => {
    reply.resolve({
      status: "committed",
      output: "B",
      snapshots: [makeCourseSnapshot("one", "2", "B")],
    });
    await tick();
  });
  assert.equal(viewResult.current.status, "scheduled");
  assert.equal(commandStatus.current, "committed");
  assert.equal(container.textContent, "B saving");
  await act(async () => {
    gate.resolve();
  });
  assert.equal(container.textContent, "B");
  assert.ok(commits.every((x) => x === "B"));
  assert.equal(reads, 1);
  await render(null);
  scope.dispose();
});

for (const destination of ["unmount", "replacement"]) {
  void test(`a saved view cannot issue another write target after ${destination}`, async () => {
    let writes = 0;
    const scope = open({
      async read(id) {
        return makeCourseSnapshot(id, "1", id);
      },
      async send() {
        writes++;
        return { status: "rejected", reason: "conflict", snapshots: [] };
      },
    });
    const saved = new Slot<ResourceView<typeof course>>();
    const target = new Slot<ViewSnapshot<typeof course>>();
    function Owner({ id }: { readonly id: string }) {
      const view = useResourceView({ scope, resource: course, key: id });
      useLayoutEffect(() => {
        if (id === "A") {
          saved.current = view;
        }
      });
      return useViewSnapshot({ view }).data.title;
    }
    function Retained() {
      const snapshot = useViewSnapshot({ view: saved.current });
      useLayoutEffect(() => {
        target.current = snapshot;
      });
      return snapshot.data.title;
    }
    await render(h("main", null, h(Owner, { id: "A" })));
    await render(
      h(
        "main",
        null,
        destination === "unmount" ? null : h(Owner, { id: "B" }),
        h(Retained),
      ),
    );
    assert.equal(container.textContent, destination === "unmount" ? "A" : "BA");
    const attempt = await executeCommand({
      command: renameCourse,
      target: target.current,
      input: { title: "edit" },
    });
    assert.deepEqual(attempt, { status: "not-started", reason: "stale" });
    assert.equal(writes, 0);
    await render(null);
    scope.dispose();
  });
}
