import assert from "node:assert/strict";
import { test } from "node:test";
import {
  act,
  createElement as h,
  use,
  useLayoutEffect,
  useOptimistic,
  useState,
  useTransition,
} from "react";
import {
  createScope,
  defineCommand,
  executeCommand,
  type ResourceSnapshot,
  type CommandResponse,
  type ViewSnapshot,
} from "async-data-views";
import {
  useResourceView,
  useViewSnapshot,
  ViewBoundary,
  type ViewUpdateResult,
  type ResourceView,
} from "async-data-views/react";
import { container, render } from "./dom.ts";
import { required, Slot, string, tick } from "./fixtures.ts";
import { label, bindLabel, labelSnapshot } from "./label.ts";

const move = defineCommand({
  id: "move",
  target: label,
  inputSchema: string,
  outputSchema: string,
}).prepare(({ target, input }) => ({ key: target.key, title: input }));

function Content({ view }: { readonly view: ResourceView<typeof label> }) {
  return useViewSnapshot({ view }).data;
}

function editor() {
  const reply = Promise.withResolvers<CommandResponse<string>>();
  const latest = new Slot<ResourceView<typeof label>>();
  const target = new Slot<ViewSnapshot<typeof label>>();
  const send = new Slot<(snapshot: ResourceSnapshot) => void>();
  const scope = createScope({
    scopeKey: "viewer",
    sources: [
      ({ publish }) => {
        send.current = publish;
        return () => {};
      },
    ],
    bindings: [
      bindLabel(async (key) => key),
      move.bind({ execute: () => reply.promise }),
    ],
  });
  function useEditor(key = "A") {
    const view = useResourceView({ scope, resource: label, key });
    const snapshot = useViewSnapshot({ view });
    useLayoutEffect(() => {
      latest.current = view;
      target.current = snapshot;
    });
    return { view, value: snapshot.data };
  }
  async function publishB() {
    await act(async () => {
      send.current(labelSnapshot("A", 2, "B"));
      await tick();
    });
  }
  function save() {
    return executeCommand({
      command: move,
      target: target.current,
      input: "B",
    });
  }
  return { scope, latest, reply, useEditor, publishB, save };
}

for (const committed of [false, true]) {
  void test(`a failed C preserves ${committed ? "B after B committed" : "A when B only finished preparing"}`, async () => {
    const gate = Promise.withResolvers<void>();
    const last = Promise.withResolvers<string>();
    const scope = createScope({
      scopeKey: "viewer",
      bindings: [bindLabel(async (id) => (id === "C" ? last.promise : id))],
    });
    const commits: string[] = [];
    function Screen({ id }: { readonly id: string }) {
      const view = useResourceView({ scope, resource: label, key: id });
      const value = useViewSnapshot({ view }).data;
      useLayoutEffect(() => {
        commits.push(value);
      });
      if (value === "B" && !committed) {
        use(gate.promise);
      }
      return value;
    }
    await render(h(Screen, { id: "A" }));
    await render(h(Screen, { id: "B" }));
    const expected = committed ? "B" : "A";
    assert.equal(container.textContent, expected);
    await render(h(Screen, { id: "C" }));
    await act(async () => {
      gate.resolve();
    });
    await act(async () => {
      last.reject(new Error("C offline"));
    });
    assert.equal(container.textContent, expected);
    assert.equal(commits.includes("B"), committed);
  });
}

for (const destination of ["unmount", "new request"]) {
  void test(`waiting for data ends on ${destination} while the command can still commit`, async () => {
    const { save, latest, reply, useEditor } = editor();
    function Screen({ id }: { readonly id: string }) {
      return useEditor(id).value;
    }
    await render(h(Screen, { id: "A" }));
    const run = save();
    const join = latest.current.update({ type: "wait-for-data", after: run });
    await tick();
    await render(destination === "unmount" ? null : h(Screen, { id: "C" }));
    const atSwitch = await Promise.race([join, tick()]);
    reply.resolve({
      status: "committed",
      output: "B",
      snapshots: [labelSnapshot("A", 2, "B")],
    });
    await join;
    assert.deepEqual(atSwitch, { status: "superseded" });
    assert.equal((await run).status, "committed");
    assert.equal(container.textContent, destination === "unmount" ? "" : "C");
    await render(h(Screen, { id: "A" }));
    assert.equal(container.textContent, "B");
  });
}

void test("waiting for data reports scheduled until the owner commits the replacement", async () => {
  const { save, latest, publishB, reply, useEditor } = editor();
  const gate = Promise.withResolvers<void>();
  function Screen() {
    const value = useEditor().value;
    if (value === "B") {
      use(gate.promise);
    }
    return value;
  }
  await render(h(Screen));
  await publishB();
  assert.equal(container.textContent, "A");
  const run = save();
  reply.resolve({
    status: "rejected",
    reason: "conflict",
    snapshots: [labelSnapshot("A", 2, "B")],
  });
  const waitForData = () =>
    latest.current.update({ type: "wait-for-data", after: run });
  assert.equal((await waitForData()).status, "scheduled");
  assert.equal(container.textContent, "A");
  await act(async () => {
    gate.resolve();
  });
  assert.equal(container.textContent, "B");
  assert.equal((await waitForData()).status, "current");
});

void test("an optimistic Action hands off to a suspended replacement without flashing the old selection", async () => {
  const { save, reply, useEditor } = editor();
  const gate = Promise.withResolvers<void>();
  const commits: string[] = [];
  const dispatch = new Slot<() => void>();
  let published: ViewUpdateResult | undefined;
  function Screen() {
    const { view, value } = useEditor();
    const [visible, optimistic] = useOptimistic(value);
    const [pending, start] = useTransition();
    useLayoutEffect(() => {
      commits.push(visible);
      dispatch.current = () => {
        start(async () => {
          optimistic("B");
          const execution = save();
          published = await view.update({
            type: "wait-for-data",
            after: execution,
          });
        });
      };
    });
    if (value === "B") {
      use(gate.promise);
    }
    return pending ? visible + " saving" : visible;
  }
  await render(h(Screen));
  assert.equal(container.textContent, "A");
  commits.length = 0;
  await act(async () => {
    dispatch.current();
  });
  assert.equal(container.textContent, "B saving");
  await act(async () => {
    reply.resolve({
      status: "committed",
      output: "B",
      snapshots: [labelSnapshot("A", 2, "B")],
    });
    await tick();
  });
  assert.deepEqual(published, { status: "scheduled" });
  assert.equal(container.textContent, "B saving");
  await act(async () => {
    gate.resolve();
  });
  assert.equal(container.textContent, "B");
  assert.ok(commits.every((value) => value === "B"));
});

for (const shared of [true, false]) {
  void test(
    shared
      ? "a newly revealed detail shares the editor's committed selection"
      : "an independent detail can advance while the editor is suspended",
    async () => {
      const { scope, publishB, useEditor } = editor();
      const gate = Promise.withResolvers<void>();
      function IndependentDetail() {
        return h(Content, {
          view: useResourceView({ scope, resource: label, key: "A" }),
        });
      }
      function Screen() {
        const [open, show] = useState(false);
        const { view, value } = useEditor();
        if (value === "B") {
          use(gate.promise);
        }
        return h(
          "button",
          {
            onClick: () => {
              show(true);
            },
          },
          value,
          open && "/",
          open && (shared ? h(Content, { view }) : h(IndependentDetail)),
        );
      }
      await render(h(Screen));
      await publishB();
      assert.equal(container.textContent, "A");
      await act(async () => {
        required(container.querySelector("button")).click();
      });
      assert.equal(container.textContent, shared ? "A/A" : "A/B");
      await act(async () => {
        gate.resolve();
      });
      assert.equal(container.textContent, "B/B");
    },
  );
}

void test("the boundary keeps the newest failure through the next retry", async () => {
  const third = Promise.withResolvers<string>();
  let reads = 0;
  const scope = createScope({
    scopeKey: "viewer",
    bindings: [
      bindLabel(() => {
        reads++;
        if (reads < 3) {
          throw new Error("failure " + String(reads));
        }
        return third.promise;
      }),
    ],
  });
  const retry = new Slot<() => Promise<unknown>>();
  function Failed(props: {
    readonly error: unknown;
    readonly view: ResourceView<typeof label>;
  }) {
    useLayoutEffect(() => {
      retry.current = () => props.view.update({ type: "refresh" });
    });
    assert.ok(props.error instanceof Error);
    return props.error.message;
  }
  function Screen() {
    const view = useResourceView({ scope, resource: label, key: "A" });
    return h(
      ViewBoundary<typeof label>,
      { view, pending: "loading", failed: Failed },
      h(Content, { view }),
    );
  }
  await render(h(Screen), () => {});
  assert.equal(container.textContent, "failure 1");
  await act(async () => {
    await retry.current();
  });
  assert.equal(container.textContent, "failure 2");
  await act(async () => {
    void retry.current();
    await tick();
  });
  const whileRetrying = container.textContent;
  await act(async () => {
    third.resolve("ready");
  });
  assert.equal(whileRetrying, "failure 2");
  assert.equal(container.textContent, "ready");
});
