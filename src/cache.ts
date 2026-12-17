import { Entry } from "./entry.js";
import type { Handler, ResourceRef } from "./model.js";

const maxIdle = 256;
const renderGraceMs = 10_000;

export class ReadCache {
  private readonly entries = new Map<string, Entry>();
  private readonly idle = new Set<Entry>();
  private readonly rendering = new Map<Entry, number>();
  private readonly bindings: ReadonlyMap<string, Handler>;
  private expiry: AbortSignal | undefined;

  constructor(bindings: ReadonlyMap<string, Handler>) {
    this.bindings = bindings;
  }

  get(ref: ResourceRef): Entry | undefined {
    const entry = this.entries.get(ref.cacheKey);
    if (entry && entry.ref.resource !== ref.resource) {
      throw new TypeError("Conflicting resource declarations: " + ref.id);
    }
    return entry;
  }

  access(ref: ResourceRef): Entry {
    const entry = this.get(ref);
    if (entry) {
      if (this.idle.delete(entry)) {
        this.idle.add(entry);
      }
      return entry;
    }
    const created = new Entry(ref, this.bindings);
    this.entries.set(ref.cacheKey, created);
    return created;
  }

  render(entry: Entry): void {
    if (entry.listeners.size === 0) {
      this.idle.delete(entry);
      this.rendering.set(entry, performance.now() + renderGraceMs);
      this.scheduleExpiry();
    }
  }

  subscribe(entry: Entry): void {
    this.rendering.delete(entry);
    this.idle.delete(entry);
    if (this.rendering.size === 0) {
      this.cancelExpiry();
    }
  }

  private cancelExpiry() {
    this.expiry?.removeEventListener("abort", this.expire);
    this.expiry = undefined;
  }

  private scheduleExpiry() {
    if (
      this.expiry ||
      this.rendering.size === 0 ||
      this.idle.size + this.rendering.size <= maxIdle
    ) {
      return;
    }
    this.expiry = AbortSignal.timeout(renderGraceMs);
    this.expiry.addEventListener("abort", this.expire, { once: true });
  }

  private readonly expire = () => {
    const now = performance.now();
    for (const [entry, deadline] of this.rendering) {
      if (!entry.active && deadline <= now) {
        this.rendering.delete(entry);
        this.release(entry);
      }
    }
    this.expiry = undefined;
    this.scheduleExpiry();
  };

  private busy(entry: Entry) {
    return (
      entry.active !== undefined ||
      entry.pins > 0 ||
      entry.parents.size > 0 ||
      entry.listeners.size > 0
    );
  }

  release(entry: Entry): void {
    if (this.busy(entry) || this.entries.get(entry.ref.cacheKey) !== entry) {
      return;
    }
    if (this.rendering.has(entry)) {
      this.rendering.set(entry, performance.now() + renderGraceMs);
      return;
    }
    this.idle.add(entry);
    this.scheduleExpiry();
    while (this.idle.size > maxIdle) {
      const oldest = this.idle.values().next().value;
      if (!oldest) {
        break;
      }
      this.idle.delete(oldest);
      if (!this.busy(oldest)) {
        this.entries.delete(oldest.ref.cacheKey);
        for (const child of oldest.dependencies) {
          child.parents.delete(oldest);
          if (!this.busy(child) && !this.rendering.has(child)) {
            this.idle.add(child);
          }
        }
      }
    }
  }

  clear(): void {
    this.cancelExpiry();
    this.rendering.clear();
    this.idle.clear();
    for (const entry of this.entries.values()) {
      entry.wake?.();
      for (const listener of entry.listeners) {
        queueMicrotask(listener);
      }
    }
    this.entries.clear();
  }
}
