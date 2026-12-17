import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import ts from "typescript";
import { API } from "tsrs/sync";
import invalid from "./invalid.json" with { type: "json" };
import completions from "./completions.json" with { type: "json" };

const template = `
import {createElement} from "react"
import * as api from "async-data-views"
import * as react from "async-data-views/react"
import * as server from "async-data-views/next"
import {executeCommand, recoverOperation, type Scope, type RecoveryToken} from "async-data-views"
import {useResourceView,useViewSnapshot} from "async-data-views/react"
import {course,renameCourse} from "./course.ts"
import {pages} from "./pages.ts"
declare const text:api.Schema<string>
declare const toggle:api.Command<"toggle","scope","start"|"stop",string,string>
declare const assetPage:api.Resource<"asset",string,string,{items:number[],nextCursor:{pos:number}|null}>
declare const feed:api.Resource<"feed",{org:string,slug:string,cursor:{pos:number}|null},Row,{items:Row[],nextCursor:{pos:number}|null}>
interface RowKey { org: string; id: string }
interface Row { title: string; stats: { total: number; currency: string } }
type Edit = {kind:"move";destination:RowKey} | {kind:"rename";title:string}
declare const row:api.Resource<"row",RowKey,Row,Row>
declare const change:api.Command<"change","scope",Edit,{key:RowKey},Row>
declare const batch:api.Command<"batch","scope",readonly RowKey[],number,string>
declare const tuple:api.Command<"pair","scope",readonly [RowKey,Row],number,string>
declare const scope:Scope
declare const recoveryToken:RecoveryToken<typeof renameCourse>
const view=useResourceView({scope,resource:course,key:"A"})
const snapshot=useViewSnapshot({view})
const grid=useResourceView({scope,resource:pages,key:"B"})
const operation=executeCommand({command:renameCourse,target:snapshot,input:{title:"edit"}})
declare const result:Awaited<typeof operation>
`;

const viewData =
  "useViewSnapshot({view:useResourceView({scope,resource:subject,key:'a'})}).data.|";
const payload = "subject.bind({async execute({payload}){payload.|}})";
const partialCases = [
  {
    name: "defineResource",
    options: [
      'id:"leaf"',
      "keySchema:text",
      "rawDataSchema:text",
      "compareRevisions:()=>0",
    ],
    finish: ".decode(raw=>({label:String(raw)}))",
    access: viewData,
  },
  {
    name: "defineDerivedResource",
    options: [
      'id:"projection"',
      "keySchema:text",
      "dependencies:{course}",
      'getKeys:()=>({course:"a"})',
    ],
    finish: ".select(values=>({label:String(values)}))",
    access: viewData,
  },
  ...["course", '"scope"'].map((target) => ({
    name: "defineCommand",
    options: [
      'id:"write"',
      target === "course"
        ? "inputSchema:text"
        : "inputSchema:api.defineSchema({parse:Number})",
      "outputSchema:text",
      "target:" + target,
    ],
    finish: ".prepare(({input})=>({label:String(input)}))",
    access: payload,
  })),
].flatMap(({ name, options, finish, access }) =>
  options.map((omitted) => {
    const remaining = options.filter((field) => field !== omitted).join(",");
    const statement = `const subject=api.${name}({${remaining}})${finish}`;
    return { statement, line: statement + ";" + access };
  }),
);
const shorthand = [
  {
    line: "api.defineSchema({parse:sourceValue=>({ | })})",
    expected: "sourceValue",
  },
  {
    line: "api.defineResource({rawDataSchema:text}).decode(rawTitle=>({ | }))",
    expected: "rawTitle",
  },
  {
    line: "api.defineDerivedResource({dependencies:{course}}).select(({course:entry})=>({ | }))",
    expected: "entry",
  },
  {
    line: "api.defineCommand({inputSchema:text}).prepare(({input:renameInput})=>({ | }))",
    expected: "renameInput",
  },
];

function checkSuggestions(
  names: readonly string[],
  expected: readonly string[] | string,
  line: string,
): void {
  if (typeof expected === "string") {
    assert.ok(names.includes(expected), line);
    return;
  }
  assert.deepEqual(names, expected, line);
}

const examples = [
  ...shorthand,
  ...Object.entries(completions).map(([line, expected]) => ({
    line,
    expected,
  })),
  ...partialCases.map(({ line }) => ({ line, expected: ["label"] })),
].map(({ line, expected }, index) => {
  const marker = line.indexOf("|");
  assert.ok(marker >= 0 && marker === line.lastIndexOf("|"), line);
  return {
    line,
    expected,
    file: join(import.meta.dirname, `editor-${index}.tsx`),
    code: template + line.replace("|", ""),
    cursor: template.length + marker,
  };
});
assert.equal(new Set(examples.map(({ line }) => line)).size, examples.length);

void test("tsrs offers only applicable names and actions while editing", () => {
  using api = new API();
  using project = api.createSnapshot({
    fileSystem: {
      kind: "layer",
      files: Object.fromEntries(examples.map(({ file, code }) => [file, code])),
    },
    openFiles: examples.map(({ file }) => file),
  });
  for (const { file, cursor, line, expected } of examples) {
    const service = project.getDefaultProjectForFile(file)?.languageService;
    assert.ok(service);
    const result = service.getCompletionsAtPosition(file, cursor);
    const names = (result?.entries ?? [])
      .filter(
        ({ insertText }) => line !== "operation.|" || insertText !== "[Symbol]",
      )
      .map(({ name }) => name.replace(/\?$/u, ""))
      .toSorted();
    checkSuggestions(names, expected, line);
  }
});
void test("TypeScript offers only applicable names and actions while editing", () => {
  const file = join(import.meta.dirname, "editor.tsx");
  let version = 0;
  let code = template;
  const options: ts.CompilerOptions = {
    module: ts.ModuleKind.NodeNext,
    jsx: ts.JsxEmit.ReactJSX,
    target: ts.ScriptTarget.ES2024,
    strict: true,
    types: ["node"],
    exactOptionalPropertyTypes: true,
    allowImportingTsExtensions: true,
    noEmit: true,
    noUncheckedIndexedAccess: true,
  };
  const service = ts.createLanguageService({
    ...ts.sys,
    useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
    getScriptFileNames: () => [file],
    getScriptVersion: (name) => String(name === file ? version : 0),
    getScriptSnapshot: (name) => {
      const data = name === file ? code : ts.sys.readFile(name);
      return data === undefined
        ? undefined
        : ts.ScriptSnapshot.fromString(data);
    },
    getCompilationSettings: () => options,
    getDefaultLibFileName: ts.getDefaultLibFilePath,
    getCurrentDirectory: () => process.cwd(),
  });
  try {
    assert.deepEqual(
      service.getSyntacticDiagnostics(file).map((d) => d.messageText),
      [],
    );
    assert.deepEqual(
      service.getSemanticDiagnostics(file).map((d) => d.messageText),
      [],
    );
    for (const { line, expected, cursor, code: sample } of examples) {
      code = sample;
      version++;
      const result = service.getCompletionsAtPosition(file, cursor, {
        includeCompletionsForModuleExports: false,
        includeCompletionsWithInsertText: false,
      });
      checkSuggestions(
        Array.from(result?.entries ?? [], (entry) => entry.name).toSorted(),
        expected,
        line,
      );
    }
  } finally {
    service.dispose();
  }
});

function propertyOrders(fields: readonly string[]): string[] {
  if (fields.length < 2) {
    return [...fields];
  }
  return fields.flatMap((field) =>
    propertyOrders(fields.filter((other) => other !== field)).map(
      (rest) => field + "," + rest,
    ),
  );
}

function callOrders(
  name: string,
  fields: readonly string[],
  expected: string,
  finish = "",
): string[] {
  return propertyOrders(fields).map(
    (options) =>
      `{const value=${name}({${options}})${finish}; value satisfies ${expected}}`,
  );
}

const inlineKey =
  "keySchema:api.defineSchema({parse(value){return String(value)}})";
const pageKey =
  "getPageKey:({key,cursor})=>({query:key.toUpperCase(),cursor:cursor===null?null:{pos:cursor.pos+1}})";
const definitionCases = [
  ...callOrders(
    "api.defineResource",
    [
      'id:"item"',
      inlineKey,
      "rawDataSchema:api.defineSchema({parse:value=>({name:String(value)})})",
      "compareRevisions:(left,right)=>left.localeCompare(right)",
    ],
    'api.Resource<"item",string,{name:string},string>',
    ".decode(raw=>raw.name.toUpperCase())",
  ),
  ...callOrders(
    "api.defineDerivedResource",
    [
      'id:"summary"',
      inlineKey,
      "dependencies:{course}",
      "getKeys:key=>({course:key.toLowerCase()})",
    ],
    'api.DerivedResource<"summary",string,string>',
    ".select(({course})=>course.title)",
  ),
  ...[inlineKey, "keySchema:string"].flatMap((key) =>
    callOrders(
      "api.definePaginatedResource",
      ['id:"assets"', key, "page:assetPage", pageKey],
      'api.PaginatedResource<"assets",string,number>',
    ),
  ),
  ...callOrders(
    "api.defineCommand",
    [
      'id:"set"',
      "target:course",
      "inputSchema:api.defineSchema({parse(value){return {title:String(value)}}})",
      "outputSchema:api.defineSchema({parse:value=>Number(value)})",
    ],
    'api.Command<"set",typeof course,{title:string},{title:string,key:string},number>',
    ".prepare(({input,target})=>({title:input.title.toUpperCase(),key:target.key}))",
  ),
];

const query = ["resource", "scope", 'key:{org:"o",id:"1"}'];
const requestCases = [
  ...callOrders(
    "useResourceView",
    [...query, "serverData"],
    "hooks.ResourceView<typeof resource>",
  ),
  ...callOrders("readForClient", query, "Promise<ServerData<typeof resource>>"),
  ...callOrders(
    "createResourceSnapshot",
    ["resource", "key", "rawData:row", 'revision:"1"'],
    "ResourceSnapshot<typeof resource>",
  ),
  ...callOrders(
    "executeCommand",
    ["command:renameCourse", "target:snapshot", 'input:{title:"Title"}'],
    "api.CommandOperation<typeof renameCourse>",
  ),
  ...callOrders(
    "view.update",
    ['type:"wait-for-data"', "after:good"],
    "Promise<hooks.ViewUpdateResult>",
  ),
  ...callOrders(
    "resource.bind",
    [
      "maxBatchSize:2",
      "async read({keys:[key]}){key.id.toUpperCase();return []}",
    ],
    "Binding",
  ),
  ...callOrders(
    "renameCourse.bind",
    [
      'async execute({payload}){return {status:"committed",output:payload.title.toUpperCase(),snapshots:[]}}',
      'async recover({payload}){return {status:"unknown",reason:payload.expectedRevision.toUpperCase(),snapshots:[]}}',
    ],
    "Binding",
  ),
  ...callOrders(
    "createScope",
    [
      'scopeKey:"x"',
      "bindings:[]",
      "sources:[({publish,scopeKey})=>{scopeKey.toUpperCase();publish(courseSnapshot);return ()=>{}}]",
    ],
    "Scope",
  ),
  ...propertyOrders([
    "view:window",
    "pending:null",
    'failed:({view})=>view.canLoadMore?"more":"end"',
  ]).map((props) => `createElement(hooks.ViewBoundary,{${props}})`),
];

for (const compiler of ["tsc", "tsrs"]) {
  void test(
    compiler + " infers every property order and rejects invalid calls",
    (t) => {
      const folder = mkdtempSync(
        join(import.meta.dirname, "..", ".type-tests-"),
      );
      t.after(() => {
        rmSync(folder, { recursive: true, force: true });
      });
      assert.equal(definitionCases.length, 120);
      assert.equal(requestCases.length, 78);
      const setup = [
        ...invalid.setup.map((line) =>
          line.replace('from "./', 'from "../test/'),
        ),
        "const text=string",
        "declare const serverData:ServerData<typeof resource>",
        ...definitionCases,
        ...requestCases,
      ];
      const errors = new Map(Object.entries(invalid.errors));
      for (const { statement } of partialCases) {
        const expression = "{" + statement + "}";
        assert.ok(!errors.has(expression), expression);
        errors.set(expression, [2345]);
      }
      const cases = [...errors.keys()];
      const fixture = join(folder, "invalid.ts");
      writeFileSync(fixture, [...setup, ...cases].join("\n"));
      const result = spawnSync(
        join("node_modules", ".bin", compiler),
        [
          "--ignoreConfig",
          "--strict",
          "--module",
          "nodenext",
          "--target",
          "es2024",
          "--types",
          "node",
          "--exactOptionalPropertyTypes",
          "--allowImportingTsExtensions",
          "--noEmit",
          "--noUncheckedIndexedAccess",
          "--verbatimModuleSyntax",
          "--pretty",
          "false",
          fixture,
        ],
        { encoding: "utf8" },
      );
      assert.ifError(result.error);
      assert.equal(result.status, 2, result.stderr || result.stdout);
      const rejected = new Set<string>();
      for (const line of result.stdout.split("\n")) {
        if (!line.includes("error TS")) {
          continue;
        }
        const diagnostic = /invalid\.ts\((\d+),\d+\): error TS(\d+):/u.exec(
          line,
        );
        assert.ok(diagnostic, line);
        const expression = cases[Number(diagnostic[1]) - setup.length - 1];
        assert.ok(expression !== undefined, line);
        assert.ok(
          errors.get(expression)?.includes(Number(diagnostic[2])) === true,
          line,
        );
        rejected.add(expression);
      }
      assert.deepEqual(rejected, new Set(cases));
    },
  );
}
