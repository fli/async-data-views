import type { ReadBinding, Resource, ResourceSnapshot } from "./contracts.js";
import type { Json } from "./identity.js";
import {
  exact,
  snapshotOf,
  type RawSnapshot,
  type ReadContext,
  type ResourceBinding,
  type ResourceRef,
} from "./model.js";

interface Pending {
  readonly ref: ResourceRef;
  readonly signal: AbortSignal;
  resolve(value: RawSnapshot): void;
  reject(error: unknown): void;
}

function stillNeeded(item: Pending): boolean {
  if (!item.signal.aborted) {
    return true;
  }
  item.reject(item.signal.reason);
  return false;
}

function validate(
  resource: Resource,
  handles: readonly ResourceSnapshot[],
  requested: ReadonlySet<string>,
): ReadonlyMap<string, RawSnapshot> {
  const rows = new Map<string, RawSnapshot>();
  for (const handle of handles) {
    const row = snapshotOf(handle);
    const { cacheKey } = row.ref;
    if (
      row.ref.resource !== resource ||
      !requested.has(cacheKey) ||
      rows.has(cacheKey)
    ) {
      throw new TypeError("Unexpected batch response identity");
    }
    rows.set(cacheKey, row);
  }
  if (rows.size !== requested.size) {
    throw new TypeError("Incomplete batch response");
  }
  return rows;
}

async function dispatch(
  batch: readonly Pending[],
  context: ReadContext,
  resource: Resource,
  read: ReadBinding<Resource>["read"],
) {
  const first = batch[0];
  if (!first) {
    return;
  }
  const controller = new AbortController();
  let remaining = batch.length;
  const withdraw = () => {
    if (--remaining === 0) {
      controller.abort(context.scopeSignal.reason);
    }
  };
  const keys: [Json, ...Json[]] = [first.ref.key];
  const requested = new Set([first.ref.cacheKey]);
  for (const item of batch) {
    if (!requested.has(item.ref.cacheKey)) {
      keys.push(item.ref.key);
      requested.add(item.ref.cacheKey);
    }
    item.signal.addEventListener("abort", withdraw, { once: true });
  }
  try {
    const response = await read({
      keys,
      signal: controller.signal,
      scopeKey: context.scopeKey,
    });
    const rows = validate(resource, response, requested);
    for (const item of batch) {
      const row = rows.get(item.ref.cacheKey);
      if (row) {
        item.resolve(row);
      }
    }
  } catch (error) {
    for (const item of batch) {
      item.reject(error);
    }
  } finally {
    for (const item of batch) {
      item.signal.removeEventListener("abort", withdraw);
    }
  }
}

export function batchReads(
  resource: Resource,
  options: ReadBinding<Resource>,
): ResourceBinding["read"] {
  exact(options, ["read", "maxBatchSize"]);
  const { maxBatchSize, read } = options;
  if (
    !Number.isSafeInteger(maxBatchSize) ||
    maxBatchSize < 1 ||
    typeof read !== "function"
  ) {
    throw new TypeError("Invalid read binding");
  }
  if (maxBatchSize === 1) {
    return async (ref, { scopeKey, signal }) => {
      const rows = await read({ keys: [ref.key], scopeKey, signal });
      const first = rows[0];
      if (!first || rows.length !== 1) {
        throw new TypeError("Expected one resource snapshot");
      }
      const row = snapshotOf(first);
      if (row.ref.resource !== resource || row.ref.cacheKey !== ref.cacheKey) {
        throw new TypeError("Unexpected resource snapshot");
      }
      return row;
    };
  }
  const queues = new WeakMap<AbortSignal, Pending[]>();
  return (ref, context) => {
    const scope = context.scopeSignal;
    return new Promise((resolve, reject) => {
      const pending = { ref, signal: context.signal, resolve, reject };
      const existing = queues.get(scope);
      if (existing) {
        existing.push(pending);
        return;
      }
      const queue = [pending];
      queues.set(scope, queue);
      queueMicrotask(() => {
        queues.delete(scope);
        for (let start = 0; start < queue.length; start += maxBatchSize) {
          const batch = queue
            .slice(start, start + maxBatchSize)
            .filter((item) => stillNeeded(item));
          void dispatch(batch, context, resource, read);
        }
      });
    });
  };
}
