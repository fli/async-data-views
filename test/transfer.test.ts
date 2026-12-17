import assert from "node:assert/strict";
import { test } from "node:test";
import {
  act,
  createElement as h,
  startTransition,
  use,
  useLayoutEffect,
  useState,
  Suspense,
} from "react";
import {
  createScope,
  defineDerivedResource,
  type Scope,
  type ServerData,
} from "async-data-views";
import { readForClient } from "async-data-views/next";
import {
  useResourceView,
  useViewSnapshot,
  type ResourceView,
} from "async-data-views/react";
import { container, hydrate, render, serverHTML } from "./dom.ts";
import { serverValues, Slot, string, tick } from "./fixtures.ts";
import {
  evictScores,
  readScore,
  score,
  scoreSnapshot,
  scoreSource,
  useScore,
} from "./score.ts";

import { server, delivery, browser } from "./servers.ts";
void test("abandoning a render with newer server data leaves committed readers untouched", async () => {
  const { scope, publish, reads } = browser();
  publish(1);
  const seen = new Set<number>();
  const show = new Slot<(visible: boolean) => void>();
  const proposed = await delivery(2);
  const gate = Promise.withResolvers<void>();
  const attempted = new Set<number>();
  let committed = false;
  function Candidate() {
    const view = useResourceView({
      scope,
      resource: score,
      key: "A",
      serverData: proposed,
    });
    useLayoutEffect(() => {
      committed = true;
    });
    const { data } = useViewSnapshot({ view });
    attempted.add(data);
    if (data === 2) {
      use(gate.promise);
    }
    return "new";
  }
  function App() {
    const [visible, setVisible] = useState(false);
    const { snapshot } = useScore(scope, "A");
    useLayoutEffect(() => {
      show.current = setVisible;
      seen.add(snapshot.data);
    }, [snapshot]);
    return visible ? h(Candidate) : "existing";
  }
  await render(h(App));
  await act(async () => {
    startTransition(() => {
      show.current(true);
    });
    await tick();
  });
  await act(async () => {
    show.current(false);
  });
  await act(async () => {
    gate.resolve();
  });
  assert.deepEqual([...attempted], [2]);
  assert.equal(committed, false);
  assert.equal(container.textContent, "existing");
  assert.deepEqual([...seen], [1]);
  assert.deepEqual(serverValues(await readScore(scope, "A")), [1]);
  assert.equal(reads(), 0);
});

interface ScreenProps {
  readonly scope: Scope;
  readonly serverData: ServerData<typeof score>;
}
function Screen({ scope, serverData }: ScreenProps) {
  const view = useResourceView({
    scope,
    resource: score,
    key: "A",
    serverData,
  });
  return h("span", null, useViewSnapshot({ view }).data);
}

void test("hydrate the server revision first, then use the newer live revision without replacing the DOM", async () => {
  const origin = server(1);
  const serverData = await readScore(origin, "A");
  container.innerHTML = await serverHTML(
    h(Screen, { scope: origin, serverData }),
  );
  const initial = container.firstElementChild;
  origin.dispose();
  assert.equal(container.textContent, "1");
  const { scope, publish, reads } = browser();
  publish(2);
  const errors = await hydrate(
    h(Screen, { scope, serverData: structuredClone(serverData) }),
  );
  assert.equal(container.textContent, "2");
  assert.equal(reads(), 0);
  assert.deepEqual(errors, []);
  assert.equal(container.firstElementChild, initial);
  await act(async () => {
    publish(3);
  });
  assert.equal(container.textContent, "3");
});

void test("a stale client navigation cannot show an evicted revision from server data", async () => {
  const { scope, publish, reads } = browser();
  publish(2);
  await tick();
  await evictScores(scope);
  await tick();
  const visible: number[] = [];
  const serverData = await delivery(1);
  function Editor() {
    const view = useResourceView({
      scope,
      resource: score,
      key: "A",
      serverData,
    });
    const snapshot = useViewSnapshot({ view });
    useLayoutEffect(() => {
      visible.push(snapshot.data);
    });
    return snapshot.data;
  }
  await render(h(Editor));
  assert.equal(container.textContent, "3");
  assert.ok(!visible.includes(1));
  assert.equal(reads(), 258);
});

function derive(select: (value: number) => number) {
  return defineDerivedResource({
    id: "workspace",
    keySchema: string,
    dependencies: { score },
    getKeys: (key) => ({ score: key }),
  }).select(({ score: value }) => select(value));
}
type Workspace = ReturnType<typeof derive>;
async function workspaceData(resource: Workspace) {
  const origin = server(1);
  const serverData = await readForClient({ scope: origin, resource, key: "A" });
  origin.dispose();
  return structuredClone(serverData);
}

function Content({ view }: { readonly view: ResourceView<Workspace> }) {
  return useViewSnapshot({ view }).data;
}

for (const inner of [true, false]) {
  void test(`derived data computes once with Suspense ${inner ? "inside" : "outside"} the owner and follows later changes`, async () => {
    let computations = 0;
    const { scope, publish, reads } = browser();
    const workspace = derive((value) => {
      computations++;
      return value * 10;
    });
    const serverData = await workspaceData(workspace);
    computations = 0;
    function Owner() {
      const view = useResourceView({
        scope,
        resource: workspace,
        key: "A",
        serverData,
      });
      return inner
        ? h(Suspense, { fallback: "busy" }, h(Content, { view }))
        : h(Content, { view });
    }
    await render(h(Owner));
    await act(async () => {
      await tick();
    });
    assert.equal(container.textContent, "10");
    assert.equal(computations, 1);
    await act(async () => {
      publish(2);
      await tick();
    });
    assert.equal(container.textContent, "20");
    assert.equal(computations, 2);
    assert.equal(reads(), 0);
  });
}

void test("delayed hydration can reuse server data that an earlier boundary already committed", async () => {
  const gate = Promise.withResolvers<void>();
  const serverData = await delivery(1);
  function Pair({
    scope,
    wait,
  }: {
    readonly scope: Scope;
    readonly wait: boolean;
  }) {
    function Later() {
      if (wait) {
        use(gate.promise);
      }
      return h(Screen, { scope, serverData });
    }
    return h(
      "div",
      null,
      h(Screen, { scope, serverData }),
      h(Suspense, { fallback: "busy" }, h(Later)),
    );
  }
  const origin = browser();
  container.innerHTML = await serverHTML(
    h(Pair, { scope: origin.scope, wait: false }),
  );
  origin.scope.dispose();
  const original = container.querySelectorAll("span");
  assert.equal(container.textContent, "11");
  const { scope, reads, publish } = browser();
  const errors = await hydrate(h(Pair, { scope, wait: true }));
  await act(async () => {
    publish(2);
  });
  assert.equal(container.textContent, "21");
  await act(async () => {
    gate.resolve();
  });
  assert.equal(container.textContent, "22");
  assert.deepEqual(errors, []);
  assert.ok([...original].every((node) => node.isConnected));
  assert.equal(reads(), 0);
});

void test("a partially warm composition uses both a live leaf and a server leaf without fetching", async () => {
  let computations = 0;
  const workspace = defineDerivedResource({
    id: "workspace",
    keySchema: string,
    dependencies: { a: score, b: score },
    getKeys: (key) => ({ a: key, b: "B" }),
  }).select(({ a, b }) => {
    computations++;
    return a + b;
  });
  const serverData = await workspaceData(workspace);
  computations = 0;
  const { scope, publish, reads } = browser();
  publish(3);
  const seen: number[] = [];
  function Pair() {
    const view = useResourceView({
      scope,
      resource: workspace,
      key: "A",
      serverData,
    });
    const { data } = useViewSnapshot({ view });
    useLayoutEffect(() => {
      seen.push(data);
    });
    return data;
  }
  await render(h(Pair));
  assert.equal(container.textContent, "5");
  assert.ok(seen.every((value) => value === 5));
  assert.equal(reads(), 0);
  assert.equal(computations, 1);
  assert.deepEqual(
    serverValues(await readForClient({ scope, resource: workspace, key: "A" })),
    [3, 2],
  );
});

void test("disposing the scope releases a pending refresh of a hydrated derived resource", async () => {
  const gate = Promise.withResolvers<void>();
  const workspace = derive((value) => value);
  const serverData = await workspaceData(workspace);
  const signal = new Slot<AbortSignal>();
  const latest = new Slot<ResourceView<Workspace>>();
  const scope = createScope({
    scopeKey: "viewer",
    bindings: [
      score.bind({
        maxBatchSize: 1,
        async read({ signal: active, keys: [key] }) {
          signal.current = active;
          await gate.promise;
          return [scoreSnapshot(key, 2)];
        },
      }),
    ],
  });
  function Owner() {
    const view = useResourceView({
      scope,
      resource: workspace,
      key: "A",
      serverData,
    });
    useLayoutEffect(() => {
      latest.current = view;
    });
    return h(Suspense, { fallback: "busy" }, h(Content, { view }));
  }
  await render(h(Owner));
  assert.equal(container.textContent, "1");
  await act(async () => {
    void latest.current.update({ type: "refresh" });
    await tick();
  });
  const read = readForClient({ scope, resource: workspace, key: "A" });
  await render(null);
  scope.dispose();
  const settled = assert.rejects(read, /no longer available/u).then(() => true);
  const prompt = await Promise.race([settled, tick()]);
  gate.resolve();
  await settled;
  assert.equal(signal.current.aborted, true);
  assert.equal(prompt, true);
});

void test("the producing scope renders its own server snapshot without recomputing it", async () => {
  let computations = 0;
  const scope = server(1);
  const resource = derive((value) => {
    computations++;
    return value;
  });
  const serverData = await readForClient({ scope, resource, key: "A" });
  function Owner() {
    const view = useResourceView({ scope, resource, key: "A", serverData });
    return useViewSnapshot({ view }).data;
  }
  assert.equal(await serverHTML(h(Owner)), "1");
  assert.equal(computations, 1);
  scope.dispose();
});

void test("a different scope key cannot render a transferred root or one of its rows", async () => {
  const { scope, reads } = browser();
  const foreign = await delivery(1, "elsewhere");
  const badRow = Object.assign({}, foreign, { scopeKey: "viewer" });
  const renderData = (serverData: ServerData<typeof score>) =>
    serverHTML(h(Screen, { scope, serverData }));
  await assert.rejects(renderData(foreign), /target mismatch/u);
  await assert.rejects(renderData(badRow), /scope mismatch/u);
  assert.equal(reads(), 0);
});

void test("nested hydration reuses matching live inputs and preserves intermediate refresh", async () => {
  const calls: string[] = [];
  const workspace = derive((value) => {
    calls.push("workspace");
    return 10 * value;
  });
  const dashboard = defineDerivedResource({
    id: "dashboard",
    keySchema: string,
    dependencies: { workspace },
    getKeys: (key) => ({ workspace: key }),
  }).select(({ workspace: value }) => {
    calls.push("dashboard");
    return 1 + value;
  });
  const origin = server(1);
  const serverData = structuredClone(
    await readForClient({ scope: origin, resource: dashboard, key: "A" }),
  );
  origin.dispose();
  calls.length = 0;
  const source = scoreSource();
  const scope = createScope({
    scopeKey: "viewer",
    sources: [source.connect],
    bindings: [
      score.bind({
        maxBatchSize: 1,
        async read({ keys: [key] }) {
          calls.push("read");
          return [scoreSnapshot(key, 2)];
        },
      }),
    ],
  });
  const latest = new Slot<ResourceView<typeof dashboard>>();
  function Dashboard() {
    const view = useResourceView({
      scope,
      resource: dashboard,
      key: "A",
      serverData,
    });
    useLayoutEffect(() => {
      latest.current = view;
    });
    return h("span", null, useViewSnapshot({ view }).data);
  }
  container.innerHTML = "<span>11</span>";
  source.publish("A", 1);
  assert.deepEqual(await hydrate(h(Dashboard)), []);
  assert.deepEqual(calls, ["workspace", "dashboard"]);
  assert.deepEqual(
    await readForClient({ scope, resource: dashboard, key: "A" }),
    serverData,
  );
  await act(async () => {
    await latest.current.update({ type: "refresh" });
  });
  assert.equal(container.textContent, "21");
  assert.deepEqual(calls, [
    "workspace",
    "dashboard",
    "read",
    "workspace",
    "dashboard",
  ]);
});

void test("a live row retires a suspended composition before its first commit", async () => {
  const gate = Promise.withResolvers<void>();
  let computations = 0;
  const resource = derive((value) => {
    computations++;
    return value;
  });
  const serverData = await workspaceData(resource);
  computations = 0;
  const { scope, reads, publish } = browser();
  function Child({ view }: { readonly view: ResourceView<Workspace> }) {
    const snapshot = useViewSnapshot({ view });
    if (snapshot.data === 1) {
      use(gate.promise);
    }
    return snapshot.data;
  }
  function Owner() {
    const view = useResourceView({ scope, resource, key: "A", serverData });
    return h(Suspense, { fallback: "busy" }, h(Child, { view }));
  }
  await render(h(Owner));
  assert.equal(container.textContent, "busy");
  await act(async () => {
    publish(2);
  });
  assert.equal(container.textContent, "2");
  await act(async () => {
    gate.resolve();
  });
  assert.equal(container.textContent, "2");
  assert.equal(computations, 2);
  assert.equal(reads(), 0);
});

void test("switching scope replaces the snapshot even for an identical resource key", async () => {
  const first = browser();
  const second = createScope({
    scopeKey: "other",
    bindings: [
      score.bind({
        maxBatchSize: 1,
        async read() {
          throw new Error("unexpected read");
        },
      }),
    ],
  });
  const serverData = await delivery(42, "other");
  await render(
    h(Screen, { scope: first.scope, serverData: await delivery(5) }),
  );
  assert.equal(container.textContent, "5");
  await render(h(Screen, { scope: second, serverData }));
  assert.equal(container.textContent, "42");
  await act(async () => {
    first.publish(6);
    first.scope.dispose();
  });
  assert.equal(container.textContent, "42");
  assert.deepEqual(await readScore(second, "A"), serverData);
});

void test("incomplete server data cannot call a missing leaf's transport during render", async () => {
  const { scope, reads } = browser();
  const resource = derive((value) => value);
  const serverData = Object.assign({}, await workspaceData(resource), {
    snapshots: [],
  });
  function Owner() {
    const view = useResourceView({ scope, resource, key: "A", serverData });
    return useViewSnapshot({ view }).data;
  }
  await assert.rejects(serverHTML(h(Owner)), /Missing server data/u);
  assert.equal(reads(), 0);
  assert.deepEqual(serverValues(await readScore(scope, "A")), [3]);
  assert.equal(reads(), 1);
});
