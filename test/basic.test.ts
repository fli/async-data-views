import assert from "node:assert/strict";
import { test } from "node:test";
import { useLayoutEffect, createElement as h, act } from "react";
import {
  createScope,
  executeCommand,
  type ResourceSnapshot,
} from "async-data-views";
import { useResourceView, useViewSnapshot } from "async-data-views/react";
import { render, container } from "./dom.ts";
import { Slot, tick } from "./fixtures.ts";
import {
  open,
  course,
  renameCourse,
  makeCourseSnapshot,
  createCourse,
  useCourseEditor,
} from "./course.ts";

void test("an edit targets the committed row, including its actual revision, even during a navigation", async () => {
  const matches = new Slot<boolean>();
  const b = Promise.withResolvers<void>();
  const remote = new Slot<(row: ResourceSnapshot) => void>();
  const reads: string[] = [];
  const writes: unknown[] = [];
  const scope = open({
    async read(id) {
      reads.push(id);
      if (id === "B") {
        await b.promise;
      }
      return makeCourseSnapshot(id, "1", id + "1");
    },
    async send({ payload }) {
      writes.push(payload);
      return {
        status: "committed",
        output: payload.title,
        snapshots: [makeCourseSnapshot("A", "3", payload.title)],
      };
    },
    listen: (publish) => {
      remote.current = publish;
    },
  });
  const snapshot = new Slot<ReturnType<typeof useCourseEditor>["snapshot"]>();
  function Screen({ id }: { readonly id: string }) {
    const editor = useCourseEditor(scope, id);
    useLayoutEffect(() => {
      snapshot.current = editor.snapshot;
      matches.current = editor.view.matchesRequestedKey;
    });
    return editor.snapshot.data.title;
  }
  await render(h(Screen, { id: "A" }));
  assert.equal(matches.current, true);
  const a = snapshot.current;
  await render(h(Screen, { id: "B" }));
  await act(async () => {
    remote.current(makeCourseSnapshot("A", "2", "A2"));
    await tick();
  });
  assert.equal(container.textContent, "A1");
  assert.equal(a, snapshot.current);
  assert.equal(snapshot.current.key, "A");
  assert.equal(matches.current, false);
  await act(async () => {
    const result = await executeCommand({
      command: renameCourse,
      target: snapshot.current,
      input: { title: "fixed" },
    });
    assert.equal(result.status, "committed");
  });
  assert.deepEqual(writes, [
    { courseId: "A", expectedRevision: "1", title: "fixed" },
  ]);
  await act(async () => {
    b.resolve();
    await tick();
  });
  assert.equal(container.textContent, "B1");
  assert.equal(snapshot.current.key, "B");
  assert.equal(matches.current, true);
  const edit = (target: typeof a) =>
    executeCommand({
      command: renameCourse,
      target,
      input: { title: "wrong" },
    });
  assert.equal((await edit(a)).status, "not-started");
  const second = snapshot.current;
  await render(null);
  assert.equal((await edit(second)).status, "not-started");
  assert.equal(writes.length, 1);
  assert.deepEqual(reads, ["A", "B"]);
  scope.dispose();
});

void test("a creation uses the declared scope as its sole target", async () => {
  const scope = open({
    async read() {
      throw new Error();
    },
    async send() {
      throw new Error();
    },
  });
  const result = await executeCommand({
    command: createCourse,
    target: scope,
    input: { title: "hello" },
  });
  assert.equal(result.status, "committed");
  assert.equal(result.output, 5);
  scope.dispose();
  const unused = createScope({ scopeKey: "viewer", bindings: [] });
  assert.equal(
    (
      await executeCommand({
        command: createCourse,
        target: unused,
        input: { title: "hello" },
      })
    ).status,
    "not-started",
  );
  unused.dispose();
});
void test("separate mounted consumers share the read but retire their own write permission", async () => {
  let reads = 0,
    writes = 0;
  const scope = open({
    async read(id) {
      reads++;
      return makeCourseSnapshot(id, "1", "Intro");
    },
    async send() {
      writes++;
      return { status: "rejected", reason: "blocked", snapshots: [] };
    },
  });
  const first = new Slot<ReturnType<typeof useCourseEditor>["snapshot"]>();
  const second = new Slot<ReturnType<typeof useCourseEditor>["snapshot"]>();
  function Child({
    view,
    id,
  }: {
    readonly view: ReturnType<typeof useCourseEditor>["view"];
    readonly id: string;
  }) {
    const item = useViewSnapshot({ view });
    useLayoutEffect(() => {
      (id === "1" ? first : second).current = item;
    });
    return item.data.title;
  }
  function Parent({ both }: { readonly both: boolean }) {
    const view = useResourceView({ scope, resource: course, key: "1" });
    return h(
      "div",
      null,
      both ? h(Child, { view, id: "1" }) : null,
      h(Child, { view, id: "2" }),
    );
  }
  await render(h(Parent, { both: true }));
  assert.equal(first.current.data, second.current.data);
  assert.notEqual(first.current, second.current);
  await render(h(Parent, { both: false }));
  assert.equal(
    (
      await executeCommand({
        command: renameCourse,
        target: first.current,
        input: { title: "gone" },
      })
    ).status,
    "not-started",
  );
  assert.equal(
    (
      await executeCommand({
        command: renameCourse,
        target: second.current,
        input: { title: "visible" },
      })
    ).status,
    "rejected",
  );
  assert.deepEqual({ reads, writes }, { reads: 1, writes: 1 });
  await render(null);
  scope.dispose();
});

void test("a view cannot wait for another scope's operation even with the same scope key", async () => {
  const options = {
    async read(id: string) {
      return makeCourseSnapshot(id, "1", "Intro");
    },
    async send(): Promise<never> {
      throw new Error("Unexpected write");
    },
  };
  const first = open(options);
  const second = open(options);
  const current = new Slot<ReturnType<typeof useCourseEditor>>();
  function Screen() {
    const editor = useCourseEditor(first, "A");
    useLayoutEffect(() => {
      current.current = editor;
    });
    return editor.snapshot.data.title;
  }
  await render(h(Screen));
  const operation = executeCommand({
    command: createCourse,
    target: second,
    input: { title: "new" },
  });
  await assert.rejects(
    current.current.view.update({ type: "wait-for-data", after: operation }),
    /another scope/u,
  );
  assert.equal((await operation).status, "committed");
  assert.equal(current.current.view.updateState.status, "idle");
  await render(null);
  first.dispose();
  second.dispose();
});
