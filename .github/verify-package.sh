set -euo pipefail
archive="$(realpath "$1")"
bin="$(pwd)/node_modules/.bin"
react_version=$(node -p "require('./package.json').devDependencies.react")
react_types=$(node -p "require('./package.json').devDependencies['@types/react']")
consumer="$(mktemp -d)"
trap 'rm -rf "$consumer"' EXIT
cd "$consumer"
cat > package.json <<'JSON'
{"name":"release-consumer","private":true,"type":"module"}
JSON
pnpm add "$archive"
node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { createResourceSnapshot, createScope, defineResource, defineSchema } from "async-data-views";
import { readForClient } from "async-data-views/next";

assert.throws(() => import.meta.resolve("react"), {code: "ERR_MODULE_NOT_FOUND"});
const text = defineSchema({parse: value => String(value)});
const resource = defineResource({
  id: "status",
  keySchema: text,
  rawDataSchema: text,
  compareRevisions: (left, right) => left.localeCompare(right),
}).decode(value => value);
const scope = createScope({
  scopeKey: "release",
  bindings: [resource.bind({
    maxBatchSize: 1,
    async read({ keys: [key] }) {
      return [createResourceSnapshot({ resource, key, revision: "1", rawData: key })];
    },
  })],
});
const data = await readForClient({ scope, resource, key: "ready" });
assert.deepEqual(JSON.parse(JSON.stringify(data)).snapshots[0].rawData, "ready");
scope.dispose();
JS
pnpm add --prefer-offline "react@$react_version" "@types/react@$react_types"
node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { useResourceView, useViewSnapshot, ViewBoundary } from "async-data-views/react";
for (const entry of [useResourceView, useViewSnapshot, ViewBoundary]) {
  assert.equal(typeof entry, "function");
}
JS
cat > consumer.tsx <<'TSX'
import { createElement, memo } from "react";
import {
  createResourceSnapshot, createScope, defineResource, defineCommand, defineSchema,
  defineDerivedResource, definePaginatedResource, executeCommand,
  type Command, type CommandResult, type Json, type Resource, type Scope,
  type ServerData, type ViewSnapshot,
} from "async-data-views";
import { useResourceView, useViewSnapshot, ViewBoundary, type ResourceView } from "async-data-views/react";
import { readForClient } from "async-data-views/next";
export const text = defineSchema({
  parse(value) {
    if (typeof value !== "string") throw new TypeError();
    return value;
  },
});
export const source = defineResource({
  id: "value",
  keySchema: text,
  rawDataSchema: text,
  compareRevisions: (left, right) => left.localeCompare(right),
});
export const resource = source.decode(value => value);
export const projection = defineDerivedResource({
  id: "summary",
  keySchema: text,
  dependencies: { resource },
  getKeys: key => ({ resource: key }),
});
export const summary = projection.select(({ resource }) => ({ title: resource }));
export const write = defineCommand({
  id: "set",
  target: resource,
  inputSchema: text,
  outputSchema: text,
});
export const command = write.prepare(({ target, input }) => ({
  key: target.key,
  revision: target.revision,
  value: input,
}));
export const bindRead = resource.bind;
export const bindWrite = command.bind;
export function schemaFor<T extends Json>(parse: (value: unknown) => T) {
  return defineSchema({ parse });
}
export function resourceFor<T extends Json>(decode: (value: string) => T) {
  return source.decode(decode);
}
export function commandFor<T extends Json>(prepare: () => T) {
  return write.prepare(prepare);
}
export function useData<R extends Resource>(scope: Scope, resource: R, key: ViewSnapshot<R>["key"]) {
  const view = useResourceView({ scope, resource, key });
  const snapshot = useViewSnapshot({ view });
  return { key: snapshot.key, data: snapshot.data, update: view.update };
}
export function committed<C extends Command>(result: CommandResult<C>) {
  if (result.status !== "committed") return null;
  const { confirmedTarget, output } = result;
  return { output, key: confirmedTarget?.key, data: confirmedTarget?.data };
}
export function bindings(resource: Resource, command: Command) {
  return { read: resource.bind, write: command.bind };
}
const page = defineResource({
  id: "page",
  keySchema: text,
  rawDataSchema: text,
  compareRevisions: (left, right) => left.localeCompare(right),
}).decode(title => ({ items: [{ title }], nextCursor: null }));
export const pages = definePaginatedResource({
  id: "pages", keySchema: text, page, getPageKey: ({ key }) => key,
});
declare const list: ResourceView<typeof pages>;
export const update = list.update;
export const boundary = createElement(ViewBoundary, {
  view: list,
  pending: null,
  failed: ({ view }) => view.canLoadMore ? "more" : "end",
});
export const memoBoundary = memo(ViewBoundary);
const scope = createScope({
  scopeKey: "consumer",
  bindings: [
    resource.bind({
      maxBatchSize: 1,
      async read({ keys: [key] }) {
        return [createResourceSnapshot({ resource, key, revision: "1", rawData: key })];
      },
    }),
    command.bind({
      async execute({ payload }) {
        return { status: "committed", output: payload.value, snapshots: [] };
      },
    }),
  ],
});
export const load = () => readForClient({ scope, resource, key: "one" });
function Value({ view }: { readonly view: ResourceView<typeof resource> }) {
  const snapshot = useViewSnapshot({ view });
  const save = (input: string) => executeCommand({ command, target: snapshot, input });
  return <button onClick={() => save("two")}>{snapshot.data satisfies string}</button>;
}
export function Screen({ serverData }: { readonly serverData: ServerData<typeof resource> }) {
  const view = useResourceView({ scope, resource, key: "one", serverData });
  return (
    <ViewBoundary
      view={view}
      pending={null}
      failed={({ view, error }) => (
        <button onClick={() => view.update({ type: "refresh" })}>{String(error)}</button>
      )}
    >
      <Value view={view} />
    </ViewBoundary>
  );
}
TSX
flags=(--ignoreConfig --module nodenext --target es2023 --strict --exactOptionalPropertyTypes --noUncheckedIndexedAccess --verbatimModuleSyntax --jsx react-jsx)
for compiler in tsc tsrs; do
  "$bin/$compiler" "${flags[@]}" --declaration --emitDeclarationOnly --outDir "$compiler" consumer.tsx
  cat > "$compiler/downstream.ts" <<'TS'
import type { CommandResult, Scope } from "async-data-views";
import {
  bindRead, bindWrite, boundary, command, commandFor, committed, projection,
  resourceFor, schemaFor, source, update, useData, write,
} from "./consumer.js";
declare const scope: Scope;
declare const result: CommandResult<typeof command>;
schemaFor(value => ({ count: Number(value) })).parse(0).count.toFixed();
const row = resourceFor(title => ({ title }));
const data = useData(scope, row, "key");
data.key.toUpperCase();
data.data.title.toUpperCase();
data.update({ type: "refresh" });
commandFor(() => ({ title: "new" })).bind({
  async execute({ payload }) {
    return { status: "committed", output: payload.title.toUpperCase(), snapshots: [] };
  },
});
const saved = committed(result);
saved?.key?.toUpperCase();
saved?.data?.toUpperCase();
saved?.output.toUpperCase();
source.decode(value => value.toUpperCase());
projection.select(({ resource }) => resource.toUpperCase());
write.prepare(({ input, target }) => input + target.key);
bindRead({ maxBatchSize: 1, async read({ keys }) { keys[0].toUpperCase(); return []; } });
bindWrite({ async execute({ payload }) {
  return { status: "committed", output: payload.value.toUpperCase(), snapshots: [] };
} });
boundary.props.view.canLoadMore satisfies boolean;
update({ type: "refresh" });
TS
  "$bin/$compiler" "${flags[@]}" --noEmit "$compiler/downstream.ts"
done
