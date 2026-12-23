import { ReadCache } from "./cache.js";
import { ScopeUnavailableError } from "./authority.js";
import type { Binding, Exact, ResourceSnapshot, Scope } from "./contracts.js";
import type { Entry } from "./entry.js";
import {
  exact,
  handlerOf,
  lookup,
  snapshotOf,
  type Handler,
  type Load,
  type Read,
  type ReadResult,
  type ResourceRef,
} from "./model.js";
import {
  readSnapshot,
  Revisions,
  type DecodedSnapshot,
} from "./observations.js";
import { collect, Delivery, serialize, type Transfer } from "./transfer.js";

interface ScopeOptions {
  readonly scopeKey: string;
  readonly bindings: readonly Binding[];
  readonly sources?: readonly ((args: {
    readonly scopeKey: string;
    readonly publish: (snapshot: ResourceSnapshot) => void;
  }) => () => void)[];
}

const scopes = new WeakMap<Scope, Runtime>();

export function createScope<A extends ScopeOptions>(
  options: Exact<A, ScopeOptions>,
): Scope {
  exact(options, ["scopeKey", "bindings", "sources"]);
  const runtime = new Runtime(options);
  const scope = Object.freeze({
    dispose: () => {
      runtime.dispose();
    },
  }) as Scope;
  scopes.set(scope, runtime);
  return scope;
}

export function runtimeOf(scope: Scope): Runtime {
  return lookup(scopes, scope);
}

// A parent can be blocked on a dependency it no longer needs. Wake every
// invalidated evaluation, after installation since abort handlers can publish.
function wakeInvalidated(dirty: ReadonlySet<Entry>) {
  for (const entry of dirty) {
    entry.wake?.();
  }
}

export class Runtime {
  readonly scopeKey: string;
  private readonly controller = new AbortController();
  readonly signal: AbortSignal = this.controller.signal;
  private readonly bindings = new Map<string, Handler>();
  private readonly cache = new ReadCache(this.bindings);
  private readonly revisions = new Revisions(this);
  private readonly deliveries = new WeakMap<Transfer, Delivery>();
  private readonly pending = new Set<Entry>();
  private readonly cleanups: (() => void)[] = [];

  constructor(options: ScopeOptions) {
    this.scopeKey = options.scopeKey;
    if (typeof this.scopeKey !== "string" || !this.scopeKey) {
      throw new TypeError("Invalid scope key");
    }
    for (const binding of options.bindings) {
      const handler = handlerOf(binding);
      if (this.bindings.has(handler.id)) {
        throw new TypeError("Duplicate binding: " + handler.id);
      }
      this.bindings.set(handler.id, handler);
    }
    try {
      for (const source of options.sources ?? []) {
        const stop = source({
          scopeKey: this.scopeKey,
          publish: (row) => {
            if (!this.signal.aborted) {
              this.applySnapshots([row]);
            }
          },
        });
        if (typeof stop !== "function") {
          throw new TypeError("Expected source cleanup");
        }
        this.cleanups.push(stop);
      }
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  binding(id: string): Handler {
    const binding = this.bindings.get(id);
    if (!binding) {
      throw new TypeError("Missing binding: " + id);
    }
    return binding;
  }

  private entry(ref: ResourceRef): Entry {
    this.signal.throwIfAborted();
    return this.cache.access(ref);
  }

  private notify(entry: Entry) {
    if (this.pending.size === 0) {
      queueMicrotask(() => {
        const changed = [...this.pending];
        this.pending.clear();
        for (const item of changed) {
          const listeners = Array.from(item.listeners);
          for (const listener of listeners) {
            listener();
          }
          this.cache.release(item);
        }
      });
    }
    this.pending.add(entry);
  }

  private dirty(entry: Entry, visited: Set<Entry>) {
    if (visited.has(entry)) {
      return;
    }
    visited.add(entry);
    entry.staged = undefined;
    entry.failed = false;
    entry.cached = undefined;
    this.notify(entry);
    for (const parent of entry.parents) {
      this.dirty(parent, visited);
    }
  }

  refresh(ref: ResourceRef, onlyFailures: boolean = false): void {
    const dirty = new Set<Entry>();
    const seen = new Set<Entry>();
    const visit = (entry: Entry) => {
      if (seen.has(entry)) {
        return;
      }
      seen.add(entry);
      if (!onlyFailures || entry.failed) {
        this.dirty(entry, dirty);
      }
      for (const child of entry.dependencies) {
        visit(child);
      }
    };
    visit(this.entry(ref));
    wakeInvalidated(dirty);
  }

  private available(row: DecodedSnapshot, previous?: DecodedSnapshot) {
    const entry = this.cache.get(row.ref);
    const next = this.revisions.choose(row, previous ?? entry?.accepted);
    return next && (next !== entry?.accepted || (entry.cached && !entry.failed))
      ? next
      : undefined;
  }

  private plan(rows: readonly DecodedSnapshot[]) {
    const selected = new Map<string, DecodedSnapshot>();
    for (const row of rows) {
      const next = this.available(row, selected.get(row.ref.cacheKey));
      if (next) {
        selected.set(row.ref.cacheKey, next);
      }
    }
    return new Map(
      Array.from(selected.values(), (row) => [this.entry(row.ref), row]),
    );
  }

  private install(
    accepted: ReadonlyMap<Entry, DecodedSnapshot>,
    invalidated?: Entry,
  ) {
    const dirty = new Set<Entry>();
    if (invalidated) {
      this.dirty(invalidated, dirty);
    }
    for (const [entry, item] of accepted) {
      if (entry.accepted === item) {
        continue;
      }
      this.dirty(entry, dirty);
      this.revisions.record(item);
      entry.accepted = item;
      entry.cached = readSnapshot(item);
    }
    wakeInvalidated(dirty);
  }

  applySnapshots(
    snapshots: readonly ResourceSnapshot[],
    target?: ResourceRef,
  ): DecodedSnapshot | undefined {
    const entry = target && this.cache.get(target);
    let accepted: Map<Entry, DecodedSnapshot>;
    let rows: readonly DecodedSnapshot[];
    try {
      rows = snapshots.map((item) => this.revisions.decode(snapshotOf(item)));
      accepted = this.plan(rows);
    } catch (error) {
      if (entry) {
        this.install(new Map(), entry);
      }
      throw error;
    }
    const covered =
      !entry ||
      accepted.has(entry) ||
      (entry.active !== undefined &&
        rows.some((row) => row.ref.cacheKey === entry.ref.cacheKey));
    this.install(accepted, covered ? undefined : entry);
    if (target) {
      const current = this.cache.get(target);
      const item = current && accepted.get(current);
      if (
        item &&
        rows.some(
          (row) =>
            row.ref.cacheKey === target.cacheKey &&
            row.revision === item.revision,
        )
      ) {
        return item;
      }
    }
    return undefined;
  }

  private async evaluate(
    entry: Entry,
    signal: AbortSignal,
    load: Load,
  ): Promise<ReadResult> {
    const { ref, binding, staged } = entry;
    if (staged?.cached) {
      const value = await staged.cached.promise;
      signal.throwIfAborted();
      await Promise.all(
        Array.from(staged.dependencies, (dependency) => {
          const child = this.entry(dependency.ref);
          if (!child.active && !child.cached && !dependency.accepted) {
            child.staged = dependency;
          }
          return load(dependency.ref);
        }),
      );
      return value;
    }
    if (!binding) {
      return { data: await entry.compose(load) };
    }
    const row = await binding.read(ref, {
      scopeKey: this.scopeKey,
      signal,
      scopeSignal: this.signal,
    });
    signal.throwIfAborted();
    entry.accepted = this.revisions.acceptRead(row, entry.accepted);
    return entry.accepted;
  }

  private async resolveRead(entry: Entry, read: Read): Promise<ReadResult> {
    try {
      for (;;) {
        this.signal.throwIfAborted();
        if (entry.cached) {
          break;
        }
        const used = new Set<Entry>();
        const controller = new AbortController();
        const load: Load = async (childRef) => {
          controller.signal.throwIfAborted();
          const child = this.entry(childRef);
          entry.link(child);
          used.add(child);
          const { data } = await this.prepare(childRef).promise;
          controller.signal.throwIfAborted();
          return data;
        };
        try {
          const interrupted = new Promise<void>((resolve) => {
            entry.wake = () => {
              controller.abort(this.signal.reason);
              resolve();
            };
          });
          const value = await Promise.race([
            this.evaluate(entry, controller.signal, load),
            interrupted,
          ]);
          this.signal.throwIfAborted();
          if (!value || controller.signal.aborted) {
            continue;
          }
          entry.retainDependencies(used, (child) => {
            this.cache.release(child);
          });
          entry.cached = read;
          return value;
        } catch (error) {
          if (error instanceof ScopeUnavailableError) {
            this.dispose(error);
          }
          if (controller.signal.aborted && !this.signal.aborted) {
            continue;
          }
          entry.failed = true;
          entry.cached = read;
          throw error;
        }
      }
    } finally {
      // Retire the attempt in the same turn that caches its result.
      // A later invalidation must never expose a settled read as active.
      entry.staged = undefined;
      entry.wake = undefined;
      entry.active = undefined;
      this.cache.release(entry);
    }
    return entry.cached.promise;
  }

  prepare(ref: ResourceRef, rendering = false): Read {
    const entry = this.entry(ref);
    if (rendering) {
      this.cache.render(entry);
    }
    const previous = entry.cached ?? entry.active;
    if (previous) {
      return previous;
    }
    const promise = Promise.resolve().then(() => this.resolveRead(entry, read));
    const read: Read = { ref, promise };
    entry.active = read;
    void promise.catch(() => {});
    return read;
  }

  subscribe(ref: ResourceRef, listener: () => void): () => void {
    const entry = this.entry(ref);
    this.cache.subscribe(entry);
    entry.listeners.add(listener);
    return () => {
      entry.listeners.delete(listener);
      this.cache.release(entry);
    };
  }

  async transfer(ref: ResourceRef): Promise<Transfer> {
    const root = this.entry(ref);
    root.pins++;
    try {
      for (;;) {
        const read = this.prepare(ref);
        await read.promise;
        this.signal.throwIfAborted();
        if (root.cached !== read) {
          continue;
        }
        const rows = collect(root);
        const transfer = serialize(ref, rows, this.scopeKey);
        this.deliveries.set(transfer, new Delivery(rows, read));
        return transfer;
      }
    } finally {
      root.pins--;
      this.cache.release(root);
    }
  }

  private delivery(ref: ResourceRef, transfer: Transfer) {
    if (transfer.scopeKey !== this.scopeKey || transfer.root !== ref.cacheKey) {
      throw new Error("Server data target mismatch");
    }
    let delivery = this.deliveries.get(transfer);
    if (!delivery) {
      delivery = new Delivery(
        transfer.snapshots.map((row) => this.revisions.fromServer(row)),
      );
      this.deliveries.set(transfer, delivery);
    }
    return delivery;
  }

  preview(ref: ResourceRef, transfer: Transfer, hydrating: boolean): Read {
    const delivery = this.delivery(ref, transfer);
    if (!hydrating && delivery.delivered) {
      return this.prepare(ref, true);
    }
    const rows: DecodedSnapshot[] = [];
    let advances = false;
    for (const row of delivery.rows) {
      const current = hydrating ? row : this.available(row);
      if (!current) {
        return this.prepare(ref, true);
      }
      advances ||= current !== this.cache.get(row.ref)?.accepted;
      rows.push(current);
    }
    const entry = this.cache.get(ref);
    if (!hydrating && !advances && entry?.cached && !entry.failed) {
      return this.prepare(ref, true);
    }
    return delivery.preview(ref, rows, hydrating, this.bindings, this.signal);
  }

  hydrate(ref: ResourceRef, transfer: Transfer): void {
    const delivery = this.delivery(ref, transfer);
    if (delivery.delivered) {
      return;
    }
    const accepted = this.plan(delivery.rows);
    const root = this.entry(ref);
    this.install(accepted);
    delivery.commit(root, accepted);
    for (const entry of accepted.keys()) {
      entry.pins++;
    }
    const release = () => {
      for (const entry of accepted.keys()) {
        entry.pins--;
        this.cache.release(entry);
      }
    };
    const read = this.prepare(ref);
    void read.promise.then(release, release);
  }

  dispose(reason: ScopeUnavailableError = new ScopeUnavailableError()): void {
    if (this.signal.aborted) {
      return;
    }
    this.controller.abort(reason);
    this.cache.clear();
    this.revisions.clear();
    const errors: unknown[] = [];
    for (const stop of this.cleanups.splice(0)) {
      try {
        stop();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, "Source cleanup failed");
    }
  }
}
