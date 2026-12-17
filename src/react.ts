"use client";
import {
  Component,
  Suspense,
  createElement as createReactElement,
  startTransition,
  use,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type ComponentType,
} from "react";
import type * as React from "react";
import type {
  Exact,
  ExactQuery,
  Query,
  Readable,
  ServerData,
  ViewSnapshot,
} from "./contracts.js";
import { exact, lookup, type Read } from "./model.js";
import { attachTarget } from "./operations.js";
import { refOf } from "./resources.js";
import { runtimeOf } from "./scope.js";
import type { Transfer } from "./transfer.js";
import {
  ViewOwner,
  queryKey,
  type ResourceView,
  type ViewState,
  type ViewUpdate,
  type ViewUpdateResult,
} from "./view.js";
export type {
  ResourceView,
  ViewUpdateState,
  ViewUpdateResult,
} from "./view.js";

const subscribeToHydration = () => () => {};
const onClient = () => false;
const onServer = () => true;
const views = new WeakMap<
  object,
  { readonly owner: ViewOwner; readonly read: Read }
>();

type ViewOptions<R extends Readable> = Query<R> & {
  readonly serverData?: ServerData<NoInfer<R>>;
};
export function useResourceView<
  R extends Readable,
  const A extends ViewOptions<R>,
>(options: ExactQuery<R, A, ViewOptions<R>>): ResourceView<R> {
  exact(options, ["scope", "resource", "key", "serverData"]);
  const { scope, resource, key, serverData }: ViewOptions<R> = options;
  const runtime = runtimeOf(scope);
  const owner = useMemo(
    () => new ViewOwner(runtime, resource),
    [runtime, resource],
  );
  const ref = refOf(owner.resource, key);
  const [stored, setStored] = useState<ViewState | null>(null);
  const state = stored?.owner === owner ? stored : null;
  runtime.signal.throwIfAborted();
  const hydrating = useSyncExternalStore(
    subscribeToHydration,
    onClient,
    onServer,
  );
  const transfer = serverData as unknown as Transfer | undefined;
  const matching = transfer?.root === ref.cacheKey ? transfer : undefined;
  const requestedKey = queryKey(ref);
  const paginated = ref.pagination !== undefined;
  const read =
    state?.read ??
    (matching
      ? runtime.preview(ref, matching, hydrating)
      : runtime.prepare(ref, true));
  const matchesRequestedKey = requestedKey === queryKey(read.ref);
  if (!matchesRequestedKey && !matching) {
    runtime.prepare(ref, true);
  }
  useLayoutEffect(
    () =>
      owner.mount((updated, transition) => {
        if (transition) {
          startTransition(() => {
            setStored(updated);
          });
        } else {
          setStored(updated);
        }
      }),
    [owner],
  );
  useLayoutEffect(() => {
    if (matching) {
      runtime.hydrate(ref, matching);
    }
    owner.commit(ref, read);
  });
  return useMemo(() => {
    const next = matchesRequestedKey ? (state?.next ?? null) : null;
    const view = Object.freeze({
      updateState: Object.freeze(
        state?.updateState ?? { status: "idle" as const },
      ),
      matchesRequestedKey,
      ...(paginated ? { canLoadMore: next !== null } : {}),
      update(intent: ViewUpdate): Promise<ViewUpdateResult> {
        exact(
          intent,
          intent.type === "wait-for-data" ? ["type", "after"] : ["type"],
        );
        if (!["refresh", "wait-for-data", "load-more"].includes(intent.type)) {
          throw new TypeError("Unknown view update");
        }
        return owner.update(requestedKey, read, next, intent);
      },
    }) as unknown as ResourceView<R>;
    views.set(view, { owner, read });
    return view;
  }, [owner, requestedKey, read, matchesRequestedKey, paginated, state]);
}

export function useViewSnapshot<R extends Readable, A extends object = object>(
  options: Exact<
    A,
    {
      readonly view: ResourceView<R>;
    }
  >,
): ViewSnapshot<R> {
  exact(options, ["view"]);
  const { owner, read } = lookup(views, options.view);
  const { data, revision } = use(read.promise);
  const snapshot = useMemo(
    () =>
      Object.freeze({ key: read.ref.key, data }) as unknown as ViewSnapshot<R>,
    [read, data],
  );
  useLayoutEffect(
    () =>
      revision === undefined
        ? undefined
        : attachTarget(snapshot, {
            runtime: owner.runtime,
            ref: read.ref,
            revision,
            data,
            isCurrent: () => owner.isCommitted(read),
          }),
    [owner, read, snapshot, revision, data],
  );
  return snapshot;
}

type BoundaryProps<R extends Readable> = {
  readonly view: ResourceView<R>;
  readonly pending: ReactNode;
  readonly failed: ComponentType<{
    readonly view: ResourceView<R>;
    readonly error: unknown;
  }>;
  readonly children?: ReactNode;
};

type BoundaryState = {
  readonly read: Read | null;
  readonly failure: { readonly error: unknown } | null;
};

class Boundary<R extends Readable> extends Component<
  BoundaryProps<R>,
  BoundaryState
> {
  override state: BoundaryState = { read: null, failure: null };
  static getDerivedStateFromProps<S extends Readable>(
    { view }: BoundaryProps<S>,
    state: BoundaryState,
  ): BoundaryState | null {
    const { read } = lookup(views, view);
    const { updateState } = view;
    if (read !== state.read) {
      return { read, failure: null };
    }
    if (
      state.failure &&
      updateState.status === "failed" &&
      !Object.is(state.failure.error, updateState.error)
    ) {
      return { read, failure: { error: updateState.error } };
    }
    return null;
  }
  static getDerivedStateFromError(
    error: unknown,
  ): Pick<BoundaryState, "failure"> {
    return { failure: { error } };
  }
  override render(): ReactNode {
    const { children, pending, failed, view } = this.props;
    if (this.state.failure) {
      return createReactElement(failed, {
        error: this.state.failure.error,
        view,
      });
    }
    return createReactElement(Suspense, { fallback: pending }, children);
  }
}

declare module "react" {
  function createElement<R extends Readable>(
    type: typeof ViewBoundary,
    props: Readonly<React.Attributes> & BoundaryProps<R>,
    ...children: readonly React.ReactNode[]
  ): React.ReactElement<
    BoundaryProps<R>,
    React.FunctionComponent<BoundaryProps<R>>
  >;
}

export function ViewBoundary<R extends Readable>(
  props: BoundaryProps<R>,
): ReactNode {
  return createReactElement(Boundary<R>, props);
}
export declare namespace ViewBoundary {
  export const displayName: "ViewBoundary";
}
Object.defineProperty(ViewBoundary, "displayName", { value: "ViewBoundary" });
