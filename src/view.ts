import type {
  CommandOperation,
  PaginatedResource,
  Readable,
  Variant,
} from "./contracts.js";
import type { Handle } from "./handle.js";
import type { Read, ResourceRef } from "./model.js";
import { operationOwner } from "./operations.js";
import type { Runtime } from "./scope.js";

export type ViewUpdateState =
  | { readonly status: "idle" }
  | { readonly status: "preparing" }
  | { readonly status: "failed"; readonly error: unknown };

export type ViewUpdateResult =
  | { readonly status: "current" | "scheduled" | "superseded" }
  | { readonly status: "failed"; readonly error: unknown };

type CommonUpdate =
  | { readonly type: "refresh" }
  | { readonly type: "wait-for-data"; readonly after: CommandOperation };
type LoadMore = { readonly type: "load-more" };
export type ViewUpdate = CommonUpdate | LoadMore;
declare const source: unique symbol;
type ViewActions<CanLoadMore extends boolean> = {
  readonly update: ResourceView.Update<CanLoadMore>;
};
export type ResourceView<R extends Readable> = Handle & {
  readonly [source]: R;
  readonly updateState: ViewUpdateState;
  readonly matchesRequestedKey: boolean;
} & (R extends PaginatedResource
    ? | ({ readonly canLoadMore: true } & ViewActions<true>)
      | ({ readonly canLoadMore: false } & ViewActions<false>)
    : ViewActions<false>);

export declare namespace ResourceView {
  interface Update<CanLoadMore extends boolean> {
    <const A extends object>(
      intent: (CanLoadMore extends true ? ViewUpdate : CommonUpdate) &
        A &
        NoInfer<[A] extends [ViewUpdate] ? Variant<A, ViewUpdate> : unknown>,
    ): Promise<ViewUpdateResult>;
  }
}
export interface ViewState {
  readonly owner: ViewOwner;
  readonly read: Read;
  readonly updateState: ViewUpdateState;
  readonly next: object | null;
}

export function queryKey(ref: ResourceRef): string {
  return ref.pagination?.queryKey ?? ref.cacheKey;
}

export class ViewOwner {
  private requested: ResourceRef | undefined;
  private target: ResourceRef | undefined;
  private prepared: Read | undefined;
  private committed: Read | undefined;
  private next: object | null = null;
  private unsubscribe: (() => void) | undefined;
  private publish:
    ((state: ViewState, transition: boolean) => void) | undefined;
  private job:
    | { read: Read; promise: Promise<ViewUpdateResult>; cancel(): void }
    | undefined;
  private generation = 0;
  private lifetime = 0;
  private readonly waiting = new Set<() => void>();
  readonly runtime: Runtime;
  readonly resource: Readable;
  constructor(runtime: Runtime, resource: Readable) {
    this.resource = resource;
    this.runtime = runtime;
  }

  mount(publish: (state: ViewState, transition: boolean) => void): () => void {
    this.publish = publish;
    return () => {
      this.leave();
      this.publish = undefined;
      this.unsubscribe?.();
      this.target = undefined;
      this.requested = undefined;
    };
  }

  private leave() {
    this.lifetime++;
    this.cancelPreparation();
    for (const stop of this.waiting) {
      stop();
    }
    this.waiting.clear();
  }

  isCommitted(read: Read): boolean {
    return this.publish !== undefined && this.committed === read;
  }

  commit(ref: ResourceRef, read: Read): void {
    this.committed = read;
    if (this.requested?.cacheKey === ref.cacheKey) {
      return;
    }
    this.leave();
    this.requested = ref;
    this.prepared = undefined;
    this.watch(ref);
    void this.prepare(ref);
  }

  private watch(ref: ResourceRef) {
    this.unsubscribe?.();
    this.target = ref;
    this.unsubscribe = this.runtime.subscribe(ref, () => {
      if (this.runtime.signal.aborted) {
        this.leave();
        this.emit(
          { status: "failed", error: this.runtime.signal.reason },
          false,
        );
        return;
      }
      void this.prepare(ref);
    });
  }

  private emit(updateState: ViewUpdateState, transition: boolean) {
    const read = transition ? this.prepared : this.committed;
    if (read) {
      this.publish?.(
        {
          owner: this,
          read,
          updateState,
          next: read === this.prepared ? this.next : null,
        },
        transition,
      );
    }
  }

  private cancelPreparation() {
    this.generation++;
    this.job?.cancel();
    this.job = undefined;
  }

  private prepare(ref: ResourceRef, base?: Read): Promise<ViewUpdateResult> {
    const read = this.runtime.prepare(ref);
    if (this.job?.read === read) {
      return this.job.promise;
    }
    if (read === this.prepared && !this.job) {
      return Promise.resolve({
        status: read === this.committed ? "current" : "scheduled",
      });
    }
    this.cancelPreparation();
    const generation = this.generation;
    this.next = null;
    this.emit({ status: "preparing" }, false);
    const preparation = read.promise.then(
      ({ data: value }): ViewUpdateResult | Promise<ViewUpdateResult> => {
        if (generation !== this.generation || this.runtime.signal.aborted) {
          return { status: "superseded" };
        }
        if (base && this.runtime.prepare(base.ref) !== base) {
          this.job = undefined;
          if (this.target) {
            void this.prepare(this.target);
          }
          return { status: "superseded" };
        }
        if (this.runtime.prepare(ref) !== read) {
          return this.prepare(ref, base);
        }
        this.prepared = read;
        if (base) {
          this.watch(ref);
        }
        this.next =
          ref.pagination &&
          typeof value === "object" &&
          value !== null &&
          "hasMore" in value &&
          value.hasMore === true
            ? {}
            : null;
        this.emit({ status: "idle" }, true);
        return { status: "scheduled" };
      },
      (error: unknown): ViewUpdateResult => {
        if (generation !== this.generation || this.runtime.signal.aborted) {
          return { status: "superseded" };
        }
        if (base && this.prepared === base) {
          this.next = {};
        }
        this.emit({ status: "failed", error }, false);
        return { status: "failed", error };
      },
    );
    let cancel: () => void;
    const interrupted = new Promise<ViewUpdateResult>((resolve) => {
      cancel = () => {
        resolve({ status: "superseded" });
      };
    });
    const promise = Promise.race([preparation, interrupted]).finally(() => {
      if (generation === this.generation) {
        this.job = undefined;
      }
    });
    this.job = {
      read,
      promise,
      cancel: () => {
        cancel();
      },
    };
    return promise;
  }

  private async waitFor(operation: CommandOperation) {
    let stop: () => void;
    const left = new Promise<void>((resolve) => {
      stop = resolve;
      this.waiting.add(stop);
    });
    await Promise.race([operation, left]).finally(() => {
      this.waiting.delete(stop);
    });
  }

  async update(
    requestedKey: string,
    read: Read,
    next: object | null,
    intent: ViewUpdate,
  ): Promise<ViewUpdateResult> {
    const lifetime = this.lifetime;
    const eligible = () =>
      this.publish !== undefined &&
      this.requested !== undefined &&
      queryKey(this.requested) === requestedKey &&
      !this.runtime.signal.aborted &&
      lifetime === this.lifetime;
    if (!eligible() || !this.target) {
      return { status: "superseded" };
    }
    if (intent.type === "wait-for-data") {
      const owner = operationOwner(intent.after);
      if (queryKey(read.ref) !== requestedKey || !owner) {
        return { status: "superseded" };
      }
      if (owner !== this.runtime) {
        throw new TypeError("Operation belongs to another scope");
      }
      await this.waitFor(intent.after);
      while (eligible()) {
        const result = await this.prepare(this.target);
        if (result.status !== "superseded") {
          return result;
        }
      }
      return { status: "superseded" };
    }
    if (intent.type === "load-more") {
      if (
        !next ||
        next !== this.next ||
        read !== this.committed ||
        read !== this.prepared ||
        !read.ref.pagination ||
        this.runtime.prepare(read.ref) !== read
      ) {
        return { status: "superseded" };
      }
      const ref = read.ref.pagination.loadMore();
      this.runtime.refresh(ref, true);
      return this.prepare(ref, read);
    }
    this.runtime.refresh(this.target);
    return this.prepare(this.target);
  }
}
