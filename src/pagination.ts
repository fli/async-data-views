import type {
  PaginatedResource,
  Resource,
  Exact,
  KeyResult,
  Accepts,
  JsonSchema,
  JsonValue,
} from "./contracts.js";
import { canonical, type Immutable } from "./identity.js";
import { exact, validateDefinition, type ResourceRef } from "./model.js";
import {
  isResource,
  reference,
  refOf,
  registerComposition,
} from "./resources.js";

type Page<C = unknown> = Resource<
  string,
  unknown,
  unknown,
  {
    readonly items: readonly unknown[];
    readonly nextCursor: C;
  }
>;
type Cursor<R extends Page> = Immutable<Resource.Data<R>["nextCursor"]> | null;
type Item<R extends Page> = Resource.Data<R>["items"][number];

export function definePaginatedResource<
  const Id extends string,
  I,
  R extends Page,
  const K,
  A extends object = object,
>(
  options: Exact<
    A,
    {
      readonly id: Id;
      readonly keySchema: JsonSchema<I>;
      readonly page: R &
        Page<NoInfer<JsonValue<Resource.Data<R>["nextCursor"]>>> &
        Accepts<{ key: unknown extends K ? never : K }>;
      readonly getPageKey: (args: {
        readonly key: Immutable<NoInfer<I>>;
        readonly cursor: Cursor<NoInfer<R>>;
      }) => KeyResult<K, Resource.Key<NoInfer<R>>>;
    }
  >,
): PaginatedResource<Id, I, Item<R>> {
  exact(options, ["id", "keySchema", "page", "getPageKey"]);
  const { id, keySchema, page, getPageKey } = options;
  validateDefinition(id, keySchema);
  if (!isResource(page) || typeof getPageKey !== "function") {
    throw new TypeError("Invalid paginated resource");
  }
  return registerComposition((resource, input) => {
    const base = reference(resource, id, keySchema, input);
    const key = base.key as Immutable<I>;
    function withPages(count: number): ResourceRef {
      return {
        ...base,
        cacheKey: JSON.stringify([id, key, count]),
        pagination: {
          queryKey: base.cacheKey,
          loadMore: () => withPages(count + 1),
        },
        async compute(load) {
          const items: unknown[] = [];
          const visited = new Set<string>();
          const cursors = new Set<string>();
          let cursor: Cursor<R> = null;
          for (let index = 0; index < count; index++) {
            const ref = refOf(page, getPageKey({ key, cursor }));
            if (visited.has(ref.cacheKey)) {
              throw new Error("Repeated page key");
            }
            visited.add(ref.cacheKey);
            const data = await load(ref);
            if (
              typeof data !== "object" ||
              data === null ||
              !("items" in data) ||
              !Array.isArray(data.items) ||
              !("nextCursor" in data)
            ) {
              throw new TypeError("Expected a page with items and nextCursor");
            }
            for (const item of data.items) {
              items.push(item);
            }
            cursor = canonical(data.nextCursor) as Cursor<R>;
            if (cursor === null) {
              break;
            }
            const cursorKey = JSON.stringify(cursor);
            if (cursors.has(cursorKey)) {
              throw new Error("Repeated pagination cursor");
            }
            cursors.add(cursorKey);
          }
          return { items, hasMore: cursor !== null };
        },
      };
    }
    return withPages(1);
  });
}
