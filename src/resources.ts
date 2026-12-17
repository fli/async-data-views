import { batchReads } from "./batch.js";
import type {
  Dependencies,
  DerivedResource,
  DerivedResourceOptions,
  Exact,
  Selection,
  Transform,
  ExactSnapshot,
  Readable,
  ReadBinding,
  Resource,
  Snapshot,
  ResourceOptions,
  ResourceSnapshot,
  Schema,
} from "./contracts.js";
import { canonical, type Immutable } from "./identity.js";
import {
  createBinding,
  exact,
  lookup,
  storeSnapshot,
  synchronous,
  validateDefinition,
  type ResourceRef,
} from "./model.js";

type Reference = (key: unknown) => ResourceRef;
const references = new WeakMap<Readable, Reference>();
const leaves = new WeakSet<Readable>();

export function isResource(value: Readable): value is Resource {
  return leaves.has(value);
}

export function refOf(resource: Readable, key: unknown): ResourceRef {
  return lookup(references, resource)(key);
}

export function reference(
  resource: Readable,
  id: string,
  keySchema: Schema<unknown>,
  input: unknown,
): ResourceRef {
  const key = canonical(keySchema.parse(input));
  return { resource, id, key, cacheKey: JSON.stringify([id, key]) };
}

export function defineResource<
  const Id extends string,
  I,
  W,
  A extends object = object,
>(
  options: Exact<A, ResourceOptions<Id, I, W>>,
): {
  readonly decode: Resource.Decode<Id, I, W>;
} {
  exact(options, ["id", "keySchema", "rawDataSchema", "compareRevisions"]);
  const { id, keySchema, rawDataSchema, compareRevisions } = options;
  validateDefinition(id, keySchema, rawDataSchema);
  if (typeof compareRevisions !== "function") {
    throw new TypeError("Invalid resource");
  }
  function decode<const T>(
    transform: Transform<W, T>,
  ): Resource<Id, I, W, Schema.Result<T>> {
    if (typeof transform !== "function") {
      throw new TypeError("Expected a decoder");
    }
    const resource = Object.freeze({
      bind: (binding: ReadBinding<Resource>) =>
        createBinding({
          type: "resource",
          id,
          resource,
          read: batchReads(resource, binding),
          decode: (rawData) =>
            synchronous(transform(rawDataSchema.parse(rawData))),
          compareRevisions,
        }),
    }) as unknown as Resource<Id, I, W, Schema.Result<T>>;
    references.set(resource, (input) =>
      reference(resource, id, keySchema, input),
    );
    leaves.add(resource);
    return resource;
  }
  return Object.freeze({ decode });
}

export function createResourceSnapshot<
  R extends Resource,
  const A extends Snapshot<R>,
>(options: ExactSnapshot<R, A>): ResourceSnapshot<R> {
  exact(options, ["resource", "key", "revision", "rawData"]);
  const { resource, key, revision, rawData } = options;
  if (!isResource(resource) || typeof revision !== "string") {
    throw new TypeError("Invalid resource snapshot");
  }
  return storeSnapshot({
    ref: refOf(resource, key),
    revision,
    rawData: canonical(rawData),
  }) as ResourceSnapshot<R>;
}

export function registerComposition<R extends Readable>(
  build: (resource: R, input: unknown) => ResourceRef,
): R {
  const resource = Object.freeze({}) as R;
  references.set(resource, (input) => build(resource, input));
  return resource;
}

export function defineDerivedResource<
  const Id extends string,
  I,
  const D extends Dependencies<D>,
  const K,
  A extends object = object,
>(
  options: Exact<A, DerivedResourceOptions<Id, I, D, K>>,
): {
  readonly select: DerivedResource.Select<Id, I, D>;
} {
  exact(options, ["id", "keySchema", "dependencies", "getKeys"]);
  const { id, keySchema, dependencies, getKeys } = options;
  validateDefinition(id, keySchema);
  if (
    Array.isArray(dependencies) ||
    Object.getOwnPropertySymbols(dependencies).length > 0
  ) {
    throw new TypeError("Expected named resource dependencies");
  }
  const children = Object.entries<Readable>(dependencies);
  if (
    typeof getKeys !== "function" ||
    children.length === 0 ||
    children.some(([, child]) => !references.has(child))
  ) {
    throw new TypeError("Expected resource dependencies");
  }
  function select<const V>(
    project: Transform<Selection<D>, V>,
  ): DerivedResource<Id, I, Schema.Result<V>> {
    if (typeof project !== "function") {
      throw new TypeError("Expected a projection");
    }
    return registerComposition((resource, input) => {
      const ref = reference(resource, id, keySchema, input);
      return {
        ...ref,
        async compute(load) {
          const keys: Readonly<Record<string, unknown>> = getKeys(
            ref.key as Immutable<I>,
          );
          const values = await Promise.all(
            children.map(async ([key, source]) => {
              if (!Object.hasOwn(keys, key)) {
                throw new TypeError("Missing dependency key");
              }
              const value = await load(refOf(source, keys[key]));
              return [key, value] as const;
            }),
          );
          return synchronous(
            project(Object.freeze(Object.fromEntries(values)) as Selection<D>),
          );
        },
      };
    });
  }
  return Object.freeze({ select });
}
