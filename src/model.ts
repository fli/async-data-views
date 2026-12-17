import type {
  Binding,
  BuildPayload,
  CallbackResult,
  Command,
  CommandOptions,
  Readable,
  Resource,
  ResourceSnapshot,
  Schema,
  Synchronous,
  TargetDefinition,
  WriteBinding,
} from "./contracts.js";
import type { Json } from "./identity.js";

export type Load = (ref: ResourceRef) => Promise<unknown>;

export interface ResourceRef {
  readonly resource: Readable;
  readonly id: string;
  readonly key: Json;
  readonly cacheKey: string;
  readonly compute?: (load: Load) => Promise<unknown>;
  readonly pagination?: {
    readonly queryKey: string;
    readonly loadMore: () => ResourceRef;
  };
}

export interface ReadResult {
  readonly data: unknown;
  readonly revision?: string;
}

export interface Read {
  readonly ref: ResourceRef;
  readonly promise: Promise<ReadResult>;
}

export interface RawSnapshot {
  readonly ref: ResourceRef;
  readonly revision: string;
  readonly rawData: Json;
}

export interface ReadContext {
  readonly scopeKey: string;
  readonly signal: AbortSignal;
  readonly scopeSignal: AbortSignal;
}

export interface ResourceBinding {
  readonly type: "resource";
  readonly id: string;
  readonly resource: Resource;
  readonly read: (
    ref: ResourceRef,
    context: ReadContext,
  ) => Promise<RawSnapshot>;
  readonly decode: (rawData: Json) => unknown;
  readonly compareRevisions: (incoming: string, current: string) => number;
}

export type CommandDefinition = CommandOptions<
  string,
  TargetDefinition,
  Json,
  unknown
> & { readonly prepare: BuildPayload<TargetDefinition, Json, Json> };

export interface CommandBinding extends WriteBinding<Command> {
  readonly type: "command";
  readonly id: string;
  readonly command: Command;
}

export type Handler = ResourceBinding | CommandBinding;

const bindings = new WeakMap<Binding, Handler>();
const snapshots = new WeakMap<ResourceSnapshot, RawSnapshot>();
const registeredSchemas = new WeakSet<Schema<unknown>>();

export function synchronous<T>(value: T): T {
  if (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    "then" in value &&
    typeof value.then === "function"
  ) {
    if (value instanceof Promise) {
      void value.catch(() => {});
    }
    throw new TypeError("Expected a synchronous result");
  }
  return value;
}

export function defineSchema<const T>(parser: {
  readonly parse: (value: unknown) => CallbackResult<T, Synchronous<T>>;
}): Schema<Schema.Result<T>> {
  const { parse } = parser;
  if (typeof parse !== "function") {
    throw new TypeError("Expected a parse method");
  }
  const schema = Object.freeze({
    parse: (value: unknown) => synchronous(parse.call(parser, value)),
  }) as Schema<Schema.Result<T>>;
  registeredSchemas.add(schema);
  return schema;
}

export function validateDefinition(
  id: string,
  ...schemas: readonly Schema<unknown>[]
): void {
  if (
    typeof id !== "string" ||
    !id ||
    schemas.some((schema) => !registeredSchemas.has(schema))
  ) {
    throw new TypeError("Expected a nonempty id and schemas from defineSchema");
  }
}

export function exact(options: object, fields: readonly string[]): void {
  for (const key of Object.keys(options)) {
    if (!fields.includes(key)) {
      throw new TypeError("Unexpected option: " + key);
    }
  }
}

export function lookup<K extends object, V extends object>(
  registry: WeakMap<K, V>,
  handle: K,
): V {
  const value = registry.get(handle);
  if (!value) {
    throw new TypeError("Unrecognized handle");
  }
  return value;
}

export function register<K extends object, V extends object>(
  registry: WeakMap<K, V>,
  value: V,
): K {
  const handle = Object.freeze({}) as K;
  registry.set(handle, value);
  return handle;
}

export function createBinding(handler: Handler): Binding {
  return register(bindings, handler);
}

export function handlerOf(binding: Binding): Handler {
  return lookup(bindings, binding);
}

export function storeSnapshot(row: RawSnapshot): ResourceSnapshot {
  return register(snapshots, row);
}

export function snapshotOf(snapshot: ResourceSnapshot): RawSnapshot {
  return lookup(snapshots, snapshot);
}
