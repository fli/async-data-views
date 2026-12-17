import type { ExactQuery, Query, Readable, ServerData } from "./contracts.js";
import { exact } from "./model.js";
import { refOf } from "./resources.js";
import { runtimeOf } from "./scope.js";

export function readForClient<R extends Readable, const A extends Query<R>>(
  options: ExactQuery<R, A>,
): Promise<ServerData<R>> {
  exact(options, ["scope", "resource", "key"]);
  const { scope, resource, key }: Query<R> = options;
  return runtimeOf(scope).transfer(refOf(resource, key)) as unknown as Promise<
    ServerData<R>
  >;
}
