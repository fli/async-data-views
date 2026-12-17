import type { Handle } from "./handle.js";
import type { Immutable, Json } from "./identity.js";

declare const token: unique symbol;

type Contextual<Hint> = NonNullable<unknown> | null | undefined | Hint;
type EmptyObject = Contextual<{ readonly [token]?: never }>;
type UnknownInput<T> = unknown extends T ? EmptyObject : unknown;
type LiteralFields<T> = {
  [K in keyof T]: T[K] extends Json ? T[K] : LiteralFields<T[K]>;
};
export type CallbackResult<T, Shape> = T &
  NoInfer<[T] extends [Shape] ? unknown : Shape> &
  NoInfer<Contextual<LiteralFields<T>>>;

type PresentKey<T, K extends keyof T> = undefined extends T[K]
  ? [Required<T>[K]] extends [never]
    ? never
    : K
  : K;
type InferredVariant<T> = Json extends T
  ? T
  : T extends readonly unknown[]
    ? { [K in keyof T]: InferredVariant<T[K]> }
    : T extends Record<string, unknown>
      ? { [K in keyof T as PresentKey<T, K>]: InferredVariant<T[K]> }
      : T;
export type Schema<T> = Handle & {
  readonly [token]: "schema";
  readonly parse: (value: unknown) => T;
};
export declare namespace Schema {
  type Result<T> = InferredVariant<T> extends infer R extends T ? R : T;
}

export type JsonValue<T, Extra = never> =
  | Json
  | Extra
  | (Json extends T
      ? never
      : T extends (...args: readonly never[]) => unknown
        ? never
        : T extends object
          ? keyof T extends never
            ? Record<string, never>
            : {
                [K in keyof T]: K extends symbol
                  ? never
                  : JsonValue<T[K], Extra>;
              }
          : never);
export type JsonSchema<T> = Schema<T> & Schema<NoInfer<JsonValue<T>>>;

type ValidInput<X, T> = UnknownInput<T> &
  NoInfer<
    | ([T] extends [X] ? unknown : never)
    | ([X] extends [JsonValue<X>] ? unknown : never)
  >;

export interface Resource<
  Id extends string = string,
  I = unknown,
  W = unknown,
  V = unknown,
> extends Readable<Id, I, W, V, "resource"> {
  readonly bind: Resource.Bind<this>;
}
export declare namespace Resource {
  type Key<R extends Readable> = R[typeof token]["key"]["value"];
  type Data<R extends Readable> = R[typeof token]["data"];
  interface Decode<Id extends string, I, W> {
    <const T>(decode: Transform<W, T>): Resource<Id, I, W, Schema.Result<T>>;
  }
  interface Bind<R extends Resource> {
    <A extends ReadBinding<R>>(options: Exact<A, ReadBinding<R>>): Binding;
  }
}

export type DerivedResource<
  Id extends string = string,
  I = unknown,
  V = unknown,
> = Readable<Id, I, never, V, "derived">;
export declare namespace DerivedResource {
  interface Select<Id extends string, I, D extends Dependencies<D>> {
    <const V>(
      select: Transform<Selection<D>, V>,
    ): DerivedResource<Id, I, Schema.Result<V>>;
  }
}

export type PaginatedResource<
  Id extends string = string,
  I = unknown,
  T = unknown,
> = Readable<
  Id,
  I,
  never,
  { readonly items: readonly T[]; readonly hasMore: boolean },
  "paginated"
>;

type RequiredFields<T> = T extends string | boolean | number
  ? T
  : { [K in keyof T]-?: RequiredFields<T[K]> };
type InputFields<X, T> = Json extends T
  ? unknown
  : [T, RequiredFields<T>] extends [X, RequiredFields<X>]
    ? unknown
    : Fields<X, T>;
type Parameter<T> = {
  readonly value: T;
  accept<const X extends T>(value: X & NoInfer<InputFields<X, T>>): void;
};
type Receiver<T> = { readonly value: T; accept(value: T): void };

export type Accepts<Args> = {
  readonly [token]: {
    readonly [K in keyof Args]: {
      readonly accept: (value: NoInfer<Args[K]>) => void;
    };
  };
};

export type Readable<
  Id extends string = string,
  I = unknown,
  W = unknown,
  V = unknown,
  Kind extends string = string,
> = Handle & {
  readonly [token]: {
    readonly type: Kind;
    readonly id: Id;
    readonly key: Parameter<Immutable<I>>;
    readonly rawData: Parameter<Immutable<W>>;
    readonly data: V;
  };
};
export type RawData<R extends Resource> = R[typeof token]["rawData"]["value"];
export type ViewSnapshot<R extends Readable> = Handle & {
  readonly [token]: { readonly type: "view-snapshot"; readonly resource: R };
  readonly key: Resource.Key<R>;
  readonly data: Immutable<Resource.Data<R>>;
};
export type Scope = Handle & { readonly [token]: "scope"; dispose(): void };
export type TargetDefinition = Resource | "scope";
export type TargetData<B extends TargetDefinition> = B extends Resource
  ? {
      readonly key: Resource.Key<B>;
      readonly revision: string;
      readonly data: Immutable<Resource.Data<B>>;
    }
  : null;

export interface Command<
  Id extends string = string,
  B extends TargetDefinition = Resource | "scope",
  I = unknown,
  P = unknown,
  V = unknown,
> extends Handle {
  readonly bind: Command.Bind<this>;
  readonly [token]: CommandInfo<Id, B, I, P, V> & {
    readonly receiver: B extends Resource
      ? Receiver<ViewSnapshot<B> | Confirmation<CommandInfo<Id, B, I, P, V>, B>>
      : Receiver<Scope>;
  };
}
export declare namespace Command {
  type Output<C extends Command> = C[typeof token]["output"];
  type Target<C extends Command> = C[typeof token]["target"];
  interface Prepare<Id extends string, B extends TargetDefinition, I, T> {
    <const P>(
      prepare: BuildPayload<B, I, P>,
    ): Command<Id, B, I, Schema.Result<P>, T>;
  }
  interface Bind<C extends Command> {
    <A extends WriteBinding<C>>(
      options: Exact<A, WriteBinding<C>> & NoInfer<Replies<A, C>>,
    ): Binding;
  }
}

type Confirmation<C, R extends Resource> = Handle & {
  readonly key: Resource.Key<R>;
  readonly data: Immutable<Resource.Data<R>>;
  readonly [token]: { readonly type: "confirmed-target"; readonly command: C };
};
type CommandInfo<Id, B extends TargetDefinition, I, P, V> = {
  readonly type: "command";
  readonly id: Id;
  readonly target: B;
  readonly input: Parameter<Immutable<I>>;
  readonly payload: P;
  readonly output: V;
};
export type CommandInput<C extends Command> = C[typeof token]["input"]["value"];
export type CommandPayload<C extends Command> = C[typeof token]["payload"];
export type Binding = Handle & { readonly [token]: "binding" };
export type ResourceSnapshot<R extends Resource = Resource> = Handle & {
  readonly [token]: {
    readonly type: "resource-snapshot";
    readonly resource: R;
  };
};
export type CommandResponse<T> = (
  | { readonly status: "committed"; readonly output: T }
  | {
      readonly status:
        "rejected" | "committed-with-unusable-response" | "unknown";
      readonly reason: unknown;
    }
) & { readonly snapshots: readonly ResourceSnapshot[] };
export type CommandRequest<C extends Command> = {
  readonly operationId: string;
  readonly signal: AbortSignal;
  readonly scopeKey: string;
  readonly payload: Immutable<CommandPayload<C>>;
};
export type ReadBinding<R extends Resource> = {
  readonly maxBatchSize: number;
  readonly read: (args: {
    readonly keys: readonly [Resource.Key<R>, ...Resource.Key<R>[]];
    readonly signal: AbortSignal;
    readonly scopeKey: string;
  }) => Promise<readonly ResourceSnapshot<NoInfer<R>>[]>;
};
type BindingResponse<C extends Command> = CommandResponse<
  Command.Output<C> & UnknownInput<Command.Output<C>>
>;
export type WriteBinding<C extends Command> = {
  readonly execute: (
    args: CommandRequest<C>,
  ) => Promise<BindingResponse<NoInfer<C>>>;
  readonly recover?: (
    args: CommandRequest<C>,
  ) => Promise<BindingResponse<NoInfer<C>>>;
};
export type RecoveryToken<C extends Command> = Handle & {
  readonly [token]: { readonly type: "recovery-token"; readonly command: C };
};
export type ConfirmedTarget<C extends Command> = Confirmation<
  C[typeof token],
  Exclude<Command.Target<C>, "scope">
>;
type Confirmed<C extends Command> =
  Command.Target<C> extends "scope" ? null : ConfirmedTarget<C> | null;
export type CommandResult<C extends Command> =
  | {
      readonly status: "not-started";
      readonly reason: "stale" | "closed" | "invalid";
    }
  | {
      readonly status: "committed";
      readonly operationId: string;
      readonly output: Command.Output<C>;
      readonly confirmedTarget: Confirmed<C>;
    }
  | {
      readonly status: "rejected" | "committed-with-unusable-response";
      readonly operationId: string;
      readonly reason: unknown;
    }
  | {
      readonly status: "unknown";
      readonly operationId: string;
      readonly reason: unknown;
      readonly recoveryToken: RecoveryToken<C> | null;
    };
export type CommandOperation<C extends Command = Command> = Promise<
  CommandResult<C>
> &
  Handle & {
    readonly [token]: {
      readonly type: "command-operation";
      readonly command: C;
    };
  };
export type ResourceOptions<Id extends string, I, W> = {
  readonly id: Id;
  readonly keySchema: JsonSchema<I>;
  readonly rawDataSchema: JsonSchema<W>;
  readonly compareRevisions: (incoming: string, current: string) => number;
};
export type CommandOptions<
  Id extends string,
  B extends TargetDefinition,
  I,
  T,
> = {
  readonly id: Id;
  readonly target: B;
  readonly inputSchema: JsonSchema<I>;
  readonly outputSchema: Schema<T>;
};
export type BuildPayload<B extends TargetDefinition, I, P> = (args: {
  readonly target: TargetData<B>;
  readonly input: Immutable<I>;
}) => CallbackResult<P, JsonValue<P>>;

export type Query<R extends Readable> = {
  readonly scope: Scope;
  readonly resource: R;
  readonly key: Resource.Key<NoInfer<R>>;
};
export type ExactQuery<
  R extends Readable,
  A extends Query<R>,
  Shape extends Query<R> = Query<R>,
> = Exact<A, Shape> & {
  readonly resource: Accepts<Pick<A, "key">>;
  readonly key: ValidInput<A["key"], Resource.Key<R>>;
};
export type Snapshot<R extends Resource> = {
  readonly resource: R;
  readonly key: Resource.Key<NoInfer<R>>;
  readonly revision: string;
  readonly rawData: RawData<NoInfer<R>>;
};
export type ExactSnapshot<R extends Resource, A extends Snapshot<R>> = Exact<
  A,
  Snapshot<R>
> & {
  readonly resource: Accepts<Pick<A, "key" | "rawData">>;
  readonly key: ValidInput<A["key"], Resource.Key<R>>;
  readonly rawData: ValidInput<A["rawData"], RawData<R>>;
};
export type ServerData<R extends Readable> = Handle & {
  readonly [token]: {
    readonly type: "server-data";
    readonly resource: (resource: R) => R;
  };
};

export type Call<C extends Command> = {
  readonly command: C;
  readonly target: NoInfer<C[typeof token]["receiver"]["value"]>;
  readonly input: CommandInput<NoInfer<C>>;
};

type Extras<X, T> = {
  readonly [K in keyof X as K extends keyof T ? never : K]: never;
};
export type Variant<X, T> = T extends unknown
  ? X extends T
    ? X & Extras<X, T>
    : never
  : never;
type ResponseFields<X, T> = X extends {
  readonly status: "committed";
  readonly output: infer O;
}
  ? { readonly output: Fields<O, T> }
  : unknown;
type Replies<A, C extends Command> = {
  readonly [K in keyof A]: A[K] extends (
    ...args: readonly never[]
  ) => Promise<infer X>
    ? (
        args: CommandRequest<C>,
      ) => Promise<
        Variant<X, CommandResponse<Command.Output<C>>> &
          ResponseFields<X, Command.Output<C>>
      >
    : A[K];
};

export type Fields<X, T> = X extends string | number | boolean
  ? X
  : Json extends T
    ? X
    : X extends object
      ? T extends unknown
        ? X extends T
          ? T extends readonly (infer Item)[]
            ? { [K in keyof X]: Fields<X[K], K extends keyof T ? T[K] : Item> }
            : { [K in keyof X]: K extends keyof T ? Fields<X[K], T[K]> : never }
          : never
        : never
      : X;

export type ExactCall<C extends Command, A extends Call<C>> = Exact<
  A,
  Call<C>
> & {
  readonly input: ValidInput<A["input"], CommandInput<C>>;
  readonly command: Accepts<{
    readonly receiver: A["target"];
    readonly input: A["input"];
  }>;
};
export type Exact<A, Shape> = A & Shape & Extras<A, Shape>;

export type Dependencies<D> = {
  readonly [K in keyof D as K]-?: K extends symbol ? never : Readable;
};
export type Synchronous<V> =
  | Json
  | (V extends { readonly then: (...args: readonly never[]) => unknown }
      ? never
      : V);
export type KeyResult<K, Expected> = Expected &
  K &
  NoInfer<Fields<K, Expected>> &
  ([keyof Expected] extends [never] ? EmptyObject : unknown);
type Keys<D extends Dependencies<D>> = {
  readonly [K in keyof D]: Resource.Key<D[K]>;
};
export type DerivedResourceOptions<
  Id extends string,
  I,
  D extends Dependencies<D>,
  K,
> = {
  readonly id: Id;
  readonly keySchema: JsonSchema<I>;
  readonly dependencies: D &
    (keyof D extends never ? never : unknown) & {
      [P in keyof D]: Accepts<{ key: P extends keyof K ? K[P] : never }>;
    };
  readonly getKeys: (key: NoInfer<Immutable<I>>) => KeyResult<K, Keys<D>>;
};
export type Selection<D extends Dependencies<D>> = {
  readonly [K in keyof D]: Immutable<Resource.Data<D[K]>>;
};
export type Transform<I, O> = (
  value: I,
) => CallbackResult<O, JsonValue<O, bigint | undefined>>;
