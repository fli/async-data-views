import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { defineSchema } from "async-data-views";

export const number = defineSchema({
  parse(value) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new TypeError("Expected a number");
    }
    return value;
  },
});
export const string = defineSchema({
  parse(value) {
    if (typeof value !== "string") {
      throw new TypeError("Expected a string");
    }
    return value;
  },
});
export const json = defineSchema({ parse: (value) => value });
export const compare = (a: string, b: string): number => Number(a) - Number(b);
export const tick = (): Promise<void> => setImmediate();
export function required<T>(value: T | undefined | null): T {
  assert.ok(value !== null && value !== undefined);
  return value;
}
export class Slot<T> {
  private value: T | undefined;
  get current(): T {
    return required(this.value);
  }
  set current(next: T) {
    this.value = next;
  }
}
export function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Expected record");
  }
  return Object.fromEntries(Object.entries(value));
}
export type ScoreRow = { revision: string; value: number };

export function serverValues(data: unknown) {
  const rows = record(data)["snapshots"];
  assert.ok(Array.isArray(rows));
  return rows.map((row: unknown) => record(row)["rawData"]);
}
