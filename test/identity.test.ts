import assert from "node:assert/strict";
import { test } from "node:test";
import { defineSchema } from "async-data-views";
import { canonical } from "../src/identity.ts";

void test("canonical keys are immutable and ambiguous identities are rejected", () => {
  const raw = { folder: 5, types: ["video"] };
  const key = canonical(raw);
  raw.types.push("image");
  assert.deepEqual(key, { folder: 5, types: ["video"] });
  assert.equal(
    JSON.stringify(key),
    JSON.stringify(canonical({ types: ["video"], folder: 5 })),
  );
  const sparse: unknown[] = [];
  sparse.length = 2;
  for (const bad of [NaN, new Date(), { value: undefined }, sparse]) {
    assert.throws(() => canonical(bad));
  }
  const cyclic: Record<string, unknown> = {};
  cyclic["self"] = cyclic;
  assert.throws(() => canonical(cyclic));
});

void test("schemas capture the parse method and preserve its receiver", () => {
  class Prefix {
    readonly #prefix = "item:";
    parse(value: unknown): string {
      return this.#prefix + String(value);
    }
  }
  const parser = new Prefix();
  const schema = defineSchema(parser);
  parser.parse = () => "changed";
  const { parse } = schema;
  assert.equal(parse(7), "item:7");
});
