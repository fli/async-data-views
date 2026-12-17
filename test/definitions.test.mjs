import assert from "node:assert/strict";
import { test } from "node:test";
import * as api from "async-data-views";
import * as next from "async-data-views/next";
import { course, lesson, makeCourseSnapshot } from "./course.ts";

void test("schemas reject unregistered copies", () => {
  const parser = { parse: String };
  const schema = api.defineSchema(parser);
  assert.deepEqual(Object.keys(schema), ["parse"]);
  assert.ok(Object.isFrozen(schema));
  assert.throws(() => api.defineSchema({ parse: 7 }), TypeError);
  assert.throws(() => api.defineSchema({}), TypeError);
  for (const keySchema of [
    parser,
    { ...schema },
    { parse: String },
    Object.create(schema),
  ]) {
    assert.throws(
      () =>
        api
          .defineResource({
            id: "item",
            keySchema,
            rawDataSchema: schema,
            compareRevisions: () => 0,
          })
          .decode(String),
      TypeError,
    );
  }
});

const rejectLater = () => Promise.reject(new Error("late"));

void test("a parser cannot return a promise or a thenable", () => {
  for (const parse of [
    async () => "value",
    rejectLater,
    () => ({ then() {} }),
  ]) {
    const schema = api.defineSchema({ parse });
    assert.throws(() => schema.parse("key"), TypeError);
  }
  const data = { then: "later" };
  assert.equal(api.defineSchema({ parse: () => data }).parse(null), data);
});

void test("async definitions fail before data is published or a command is sent", async () => {
  const text = api.defineSchema({ parse: String });
  const options = {
    keySchema: text,
    rawDataSchema: text,
    compareRevisions: () => 0,
  };
  const invalid = api
    .defineResource({ id: "async", ...options })
    .decode(rejectLater);
  const derived = api
    .defineDerivedResource({
      id: "summary",
      keySchema: text,
      dependencies: { course },
      getKeys: (key) => ({ course: key }),
    })
    .select(rejectLater);
  const command = api
    .defineCommand({
      id: "save",
      target: "scope",
      inputSchema: text,
      outputSchema: text,
    })
    .prepare(rejectLater);
  let sent = false;
  const scope = api.createScope({
    scopeKey: "viewer",
    bindings: [
      course.bind({
        maxBatchSize: 1,
        async read({ keys: [key] }) {
          return [makeCourseSnapshot(key, "1", "title")];
        },
      }),
      invalid.bind({
        maxBatchSize: 1,
        async read({ keys: [key] }) {
          return [
            api.createResourceSnapshot({
              resource: invalid,
              key,
              revision: "1",
              rawData: key,
            }),
          ];
        },
      }),
      command.bind({
        async execute() {
          sent = true;
          return { status: "committed", output: "ok", snapshots: [] };
        },
      }),
    ],
  });
  try {
    for (const resource of [invalid, derived]) {
      await assert.rejects(next.readForClient({ scope, resource, key: "A" }), {
        name: "TypeError",
        message: "Expected a synchronous result",
      });
    }
    const result = await api.executeCommand({
      command,
      target: scope,
      input: "A",
    });
    assert.deepEqual(result, { status: "not-started", reason: "invalid" });
    assert.equal(sent, false);
  } finally {
    scope.dispose();
  }
});

void test("a pending definition exposes only its required final step", () => {
  const schema = api.defineSchema({ parse: String });
  const resource = api.defineResource({
    id: "pending",
    keySchema: schema,
    rawDataSchema: schema,
    compareRevisions: () => 0,
  });
  const derived = api.defineDerivedResource({
    id: "derived",
    keySchema: schema,
    dependencies: { course },
    getKeys: (key) => ({ course: key }),
  });
  const command = api.defineCommand({
    id: "edit",
    target: course,
    inputSchema: schema,
    outputSchema: schema,
  });
  for (const [definition, method] of [
    [resource, "decode"],
    [derived, "select"],
    [command, "prepare"],
  ]) {
    assert.deepEqual(Reflect.ownKeys(definition), [method]);
    assert.ok(Object.isFrozen(definition));
    assert.throws(() => definition[method](), TypeError);
    assert.throws(() => definition[method]({}), TypeError);
    assert.throws(
      () => api.createScope({ scopeKey: "test", bindings: [definition] }),
      TypeError,
    );
    assert.throws(
      () =>
        api.createResourceSnapshot({
          resource: definition,
          key: "A",
          revision: "1",
          rawData: "B",
        }),
      TypeError,
    );
    assert.throws(
      () =>
        api.defineCommand({
          id: "write",
          target: definition,
          inputSchema: schema,
          outputSchema: schema,
        }),
      TypeError,
    );
    assert.throws(
      () =>
        api.defineDerivedResource({
          id: "other",
          keySchema: schema,
          dependencies: { definition },
          getKeys: (key) => ({ definition: key }),
        }),
      TypeError,
    );
  }
});

void test("detached final steps keep the original schemas, dependencies and target", async () => {
  const text = api.defineSchema({ parse: String });
  const invalid = api.defineSchema({
    parse() {
      throw new Error("changed schema");
    },
  });
  const options = {
    id: "row",
    keySchema: text,
    rawDataSchema: text,
    compareRevisions: () => 0,
  };
  const { decode } = api.defineResource(options);
  options.rawDataSchema = invalid;
  const row = decode((value) => ({ value }));
  const dependencies = { row };
  const { select } = api.defineDerivedResource({
    id: "label",
    keySchema: text,
    dependencies,
    getKeys: (key) => ({ row: key }),
  });
  dependencies.row = lesson;
  const seen = [];
  const label = select(({ row: item }) => {
    seen.push(item.value);
    return item.value;
  });
  const write = {
    id: "send",
    target: "scope",
    inputSchema: text,
    outputSchema: text,
  };
  const { prepare } = api.defineCommand(write);
  write.target = course;
  write.outputSchema = invalid;
  const send = prepare(({ input }) => ({ value: input }));
  const scope = api.createScope({
    scopeKey: "test",
    bindings: [
      row.bind({
        maxBatchSize: 1,
        async read({ keys: [key] }) {
          return [
            api.createResourceSnapshot({
              resource: row,
              key,
              revision: "1",
              rawData: key,
            }),
          ];
        },
      }),
      send.bind({
        async execute({ payload }) {
          return { status: "committed", output: payload.value, snapshots: [] };
        },
      }),
    ],
  });
  try {
    await next.readForClient({ scope, resource: label, key: "A" });
    assert.deepEqual(seen, ["A"]);
    const result = await api.executeCommand({
      command: send,
      target: scope,
      input: "B",
    });
    assert.equal(result.status, "committed");
    assert.equal(result.output, "B");
  } finally {
    scope.dispose();
  }
});

void test("invalid declarations fail before a scope can register them", () => {
  const schema = api.defineSchema({ parse: String });
  const options = {
    id: "record",
    keySchema: schema,
    rawDataSchema: schema,
    compareRevisions: () => 0,
  };
  for (const change of [
    { id: 9 },
    { id: "" },
    { keySchema: {} },
    { rawDataSchema: null },
    { decode: String },
    { compareRevisions: 0 },
  ]) {
    assert.throws(
      () => api.defineResource({ ...options, ...change }),
      TypeError,
    );
  }
  const command = {
    id: "record.set",
    target: course,
    inputSchema: schema,
    outputSchema: schema,
  };
  for (const change of [
    { id: 7 },
    { target: {} },
    { inputSchema: {} },
    { outputSchema: null },
    { prepare: String },
  ]) {
    assert.throws(
      () => api.defineCommand({ ...command, ...change }),
      TypeError,
    );
  }
  const derived = {
    id: "derived",
    keySchema: schema,
    dependencies: { course },
    getKeys: (key) => ({ course: key }),
  };
  for (const change of [
    { dependencies: {} },
    { dependencies: [course] },
    { dependencies: { course, [Symbol("other")]: lesson } },
    { dependencies: { course: {} } },
    { select: String },
    { getKeys: false },
  ]) {
    assert.throws(
      () => api.defineDerivedResource({ ...derived, ...change }),
      TypeError,
    );
  }
  const list = {
    id: "list",
    keySchema: schema,
    page: course,
    getPageKey: ({ key }) => String(key),
  };
  for (const change of [
    { keySchema: {} },
    { page: {} },
    { getPageKey: 0 },
    { getItems: () => [] },
    { getNextCursor: () => null },
  ]) {
    assert.throws(
      () => api.definePaginatedResource({ ...list, ...change }),
      TypeError,
    );
  }
});
