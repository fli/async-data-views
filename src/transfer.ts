import { Entry } from "./entry.js";
import type { Handler, Read, ResourceRef } from "./model.js";
import {
  readSnapshot,
  type DecodedSnapshot,
  type SerializedSnapshot,
} from "./observations.js";

export interface Transfer {
  readonly scopeKey: string;
  readonly root: string;
  readonly snapshots: readonly SerializedSnapshot[];
}

export function serialize(
  root: ResourceRef,
  rows: readonly DecodedSnapshot[],
  scopeKey: string,
): Transfer {
  const snapshots = rows.map(({ ref, revision, rawData }) =>
    Object.freeze({
      scopeKey,
      id: ref.id,
      key: ref.key,
      revision,
      rawData,
    }),
  );
  return Object.freeze({
    root: root.cacheKey,
    scopeKey,
    snapshots: Object.freeze(snapshots),
  });
}

interface Staged {
  readonly root: Entry;
  readonly rows: readonly DecodedSnapshot[];
}

function stage(
  ref: ResourceRef,
  rows: readonly DecodedSnapshot[],
  bindings: ReadonlyMap<string, Handler>,
  signal: AbortSignal,
): Staged {
  const entries = new Map<string, Entry>();
  for (const row of rows) {
    const entry = new Entry(row.ref, bindings);
    if (entries.has(row.ref.cacheKey)) {
      throw new Error("Duplicate server snapshot: " + row.ref.id);
    }
    entry.accepted = row;
    entry.cached = readSnapshot(row);
    entries.set(row.ref.cacheKey, entry);
  }
  function prepare(target: ResourceRef): Entry {
    const previous = entries.get(target.cacheKey);
    if (previous) {
      if (previous.ref.resource !== target.resource) {
        throw new TypeError("Conflicting resource declarations: " + target.id);
      }
      return previous;
    }
    const entry = new Entry(target, bindings);
    entries.set(target.cacheKey, entry);
    const promise = Promise.resolve().then(async () => {
      signal.throwIfAborted();
      const data = await entry.compose(async (child) => {
        signal.throwIfAborted();
        const dependency = prepare(child);
        entry.link(dependency);
        const read = dependency.cached;
        if (!read) {
          throw new TypeError("Missing server data: " + child.id);
        }
        return (await read.promise).data;
      });
      return { data };
    });
    entry.cached = { ref: target, promise };
    void promise.catch(() => {});
    return entry;
  }
  return { root: prepare(ref), rows };
}

export function collect(root: Entry): readonly DecodedSnapshot[] {
  const rows: DecodedSnapshot[] = [];
  const visited = new Set<Entry>();
  function walk(entry: Entry) {
    if (visited.has(entry)) {
      return;
    }
    visited.add(entry);
    if (entry.accepted) {
      rows.push(entry.accepted);
    } else if (entry.dependencies.size === 0) {
      throw new Error("Missing resource snapshot: " + entry.ref.id);
    }
    for (const child of entry.dependencies) {
      walk(child);
    }
  }
  walk(root);
  return rows;
}

export class Delivery {
  readonly rows: readonly DecodedSnapshot[];
  delivered: boolean;
  private staged: Staged | undefined;
  private server: Read | undefined;

  constructor(rows: readonly DecodedSnapshot[], server?: Read) {
    this.rows = rows;
    this.server = server;
    this.delivered = server !== undefined;
  }

  preview(
    ref: ResourceRef,
    rows: readonly DecodedSnapshot[],
    hydrating: boolean,
    bindings: ReadonlyMap<string, Handler>,
    signal: AbortSignal,
  ): Read {
    let read = hydrating ? this.server : undefined;
    if (!read) {
      if (!this.staged || this.staged.rows.some((row, i) => row !== rows[i])) {
        this.staged = stage(ref, rows, bindings, signal);
      }
      read = this.staged.root.cached;
      if (hydrating) {
        this.server = read;
      }
    }
    if (read?.ref.resource !== ref.resource) {
      throw new TypeError("Conflicting resource declarations: " + ref.id);
    }
    return read;
  }

  commit(root: Entry, accepted: ReadonlyMap<Entry, DecodedSnapshot>): void {
    const { staged } = this;
    this.delivered = true;
    this.staged = undefined;
    if (!staged || root.cached || root.active || staged.root.accepted) {
      return;
    }
    const current = new Map(
      Array.from(accepted, ([entry, row]) => [
        entry.ref.cacheKey,
        row.revision,
      ]),
    );
    if (
      staged.rows.some((row) => current.get(row.ref.cacheKey) !== row.revision)
    ) {
      return;
    }
    root.staged = staged.root;
    for (const leaf of accepted.keys()) {
      root.link(leaf);
    }
  }
}
