import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import ts from "typescript";

type Edit = (node: ts.Node) => string | null;
export type Fault = readonly [
  name: string,
  file: string,
  method: string,
  edit: Edit,
  witness: readonly string[],
];

function field(node: ts.Node, name: string) {
  return ts.isPropertyAccessExpression(node) && node.name.text === name;
}

function call(node: ts.Node, name: string): node is ts.CallExpression {
  return (
    ts.isCallExpression(node) &&
    (field(node.expression, name) ||
      (ts.isIdentifier(node.expression) && node.expression.text === name))
  );
}

function binary(kind: ts.SyntaxKind, value: string): Edit {
  return (node) =>
    ts.isBinaryExpression(node) && node.operatorToken.kind === kind
      ? value
      : null;
}

function argument(name: string, index: number, value: string): Edit {
  return (node) =>
    call(node.parent, name) && node.parent.arguments[index] === node
      ? value
      : null;
}

function assign(node: ts.Node, key: string): node is ts.BinaryExpression {
  return (
    ts.isBinaryExpression(node) &&
    field(node.left, key) &&
    node.operatorToken.kind === ts.SyntaxKind.EqualsToken
  );
}

export const faults: readonly Fault[] = [
  [
    "accept an older revision",
    "observations",
    "choose",
    binary(ts.SyntaxKind.LessThanToken, "false"),
    ["Publish(2)", "Publish(1)"],
  ],
  [
    "forget the floor on eviction",
    "observations",
    "choose",
    (node) => (call(node, "get") ? "undefined" : null),
    ["Publish(2)", "Evict", "Read", "Reply(1)"],
  ],
  [
    "ignore conflicting values at equal revision",
    "observations",
    "choose",
    binary(ts.SyntaxKind.ExclamationEqualsEqualsToken, "false"),
    ["Publish(2)", "Conflict(2)"],
  ],
  [
    "forget the floor on transport failure",
    "scope",
    "resolveRead",
    (node) =>
      assign(node, "failed")
        ? "this.revisions.clear(); " + node.getText()
        : null,
    ["Publish(2)", "Refresh", "Reply(0)", "Evict", "Read", "Reply(1)"],
  ],
  [
    "let an equal revision cancel a refresh",
    "observations",
    "choose",
    binary(ts.SyntaxKind.AmpersandAmpersandToken, "false"),
    ["Publish(1)", "Refresh", "Command(1)"],
  ],
  [
    "lose a wake-up",
    "scope",
    "wakeInvalidated",
    (node) => (call(node, "wake") ? "void 0" : null),
    ["Read", "Publish(2)"],
  ],
  [
    "strand a pre-commit refresh",
    "scope",
    "install",
    (node) =>
      call(node.parent, "dirty") &&
      node.parent.arguments[1] === node &&
      !ts.findAncestor(node, ts.isForOfStatement)
        ? "new Set()"
        : null,
    ["Publish(1)", "BeginWrite", "Refresh", "Invalidate(0)"],
  ],
  [
    "start a duplicate read",
    "scope",
    "prepare",
    (node) =>
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
        ? node.left.getText()
        : null,
    ["Read", "Read"],
  ],
  [
    "ignore command evidence",
    "operations",
    "complete",
    argument("applySnapshots", 0, "[]"),
    ["Read", "Command(2)"],
  ],
  [
    "ignore hydration evidence",
    "scope",
    "hydrate",
    (node) => (call(node, "plan") ? "new Map()" : null),
    ["Read", "Hydrate(2)"],
  ],
  [
    "leave a reader behind at disposal",
    "scope",
    "dispose",
    (node) =>
      call(node, "clear") &&
      ts.isPropertyAccessExpression(node.expression) &&
      field(node.expression.expression, "cache")
        ? "void 0"
        : null,
    ["Read", "Dispose"],
  ],
  [
    "record a superseded answer",
    "scope",
    "evaluate",
    (node) =>
      call(node, "throwIfAborted") && !ts.findAncestor(node, ts.isIfStatement)
        ? "void 0"
        : null,
    ["Read", "Publish(2)", "Late(3)"],
  ],
];

export const batchFaults: readonly Fault[] = [
  [
    "abort a batch after only one row retires",
    "batch",
    "dispatch",
    (node) => {
      if (
        ts.isIfStatement(node) &&
        ts.isBlock(node.thenStatement) &&
        node.thenStatement.statements.some(
          (statement) =>
            ts.isExpressionStatement(statement) &&
            call(statement.expression, "abort"),
        )
      ) {
        return node.thenStatement.getText();
      }
      return null;
    },
    ["Deliver(1,0)"],
  ],
  [
    "install the valid prefix of an invalid batch",
    "operations",
    "complete",
    (node) =>
      call(node, "applySnapshots")
        ? "(response.snapshots.forEach(row => runtime.applySnapshots([row])), " +
          node.getText() +
          ")"
        : null,
    ["Malformed"],
  ],
];

export const receiptFaults: readonly Fault[] = [
  [
    "report a lost response as a rejection",
    "operations",
    "start",
    (node) =>
      ts.isStringLiteral(node) && node.text === "unknown" ? '"rejected"' : null,
    ["Apply", "Uncertain(FALSE)"],
  ],
  [
    "re-execute a write on recovery",
    "operations",
    "recoverOperation",
    argument("start", 1, "operation.binding.execute"),
    ["Uncertain(TRUE)", "Recover"],
  ],
  [
    "change identity on recovery",
    "operations",
    "start",
    argument(
      "send",
      0,
      "send === operation.binding.recover ? { ...request, operationId: crypto.randomUUID() } : request",
    ),
    ["Uncertain(FALSE)", "Recover"],
  ],
  [
    "send a second concurrent recovery",
    "operations",
    "recoverOperation",
    (node) =>
      node.kind === ts.SyntaxKind.QuestionQuestionEqualsToken ? "=" : null,
    ["Uncertain(FALSE)", "Recover", "Recover"],
  ],
  [
    "keep a completed unknown recovery",
    "operations",
    "uncertain",
    (node) =>
      ts.isDeleteExpression(node) && field(node.expression, "recovery")
        ? "void 0"
        : null,
    ["Uncertain(FALSE)", "Recover", "Uncertain(FALSE)", "Recover"],
  ],
  [
    "rewrite a past result on recovery",
    "operations",
    "start",
    (node) =>
      ts.isReturnStatement(node) &&
      node.expression &&
      call(node.expression, "complete")
        ? "const value = " +
          node.expression.getText() +
          "; if (operation.prior) Object.assign(operation.prior, value); operation.prior = value; return value;"
        : null,
    ["Apply", "Uncertain(FALSE)", "Recover", "Confirm(FALSE,FALSE)"],
  ],
];

export const synchronous: Fault = [
  "skip wakes across same-turn installs",
  "scope",
  "install",
  (node) => {
    if (!ts.isBlock(node) || !ts.isMethodDeclaration(node.parent)) {
      return null;
    }
    const statements = node.statements.map(
      (statement) =>
        (ts.isExpressionStatement(statement) &&
        call(statement.expression, "wakeInvalidated")
          ? "if (notify) "
          : "") + statement.getText(),
    );
    return (
      "{ const notify = this.pending.size === 0; " +
      statements.join("\n") +
      " }"
    );
  },
  ["Deliver(2,0)", "Deliver(0,3)"],
];

export const deferred: Fault = [
  "defer retirement of a settled attempt",
  "scope",
  "resolveRead",
  (node) =>
    assign(node, "active")
      ? "queueMicrotask(() => { " + node.getText() + "; })"
      : null,
  ["Reply(2)", "Invalidate", "Join", "Reply(3)"],
];

export const staleParent: Fault = [
  "leave a completed projection in the cache",
  "scope",
  "dirty",
  (node) =>
    call(node, "dirty") && ts.findAncestor(node, ts.isForOfStatement)
      ? "parent.cached || " + node.getText()
      : null,
  ["Join", "Reply(2)", "Invalidate", "Join", "Reply(3)"],
];

export const failedSelection: Fault = [
  "select a failed replacement",
  "view",
  "prepare",
  (node) => {
    if (call(node, "emit")) {
      const state = node.arguments[0];
      if (
        state &&
        ts.isObjectLiteralExpression(state) &&
        state.properties.some(
          (prop) =>
            ts.isPropertyAssignment(prop) &&
            ts.isStringLiteral(prop.initializer) &&
            prop.initializer.text === "failed",
        )
      ) {
        return "this.prepared = read; this.emit(" + state.getText() + ", true)";
      }
    }
    return null;
  },
  ['Request("B")', 'Prepare("B")', 'Request("C")', 'Release("B")', 'Fail("C")'],
];

// Only this adapter knows the package's private methods. Require exactly one
// matching syntax node before the behavioral comparison is allowed to start.
function inject(code: string, [name, file, method, edit]: Fault) {
  const tree = ts.createSourceFile(
    file + ".js",
    code,
    ts.ScriptTarget.Latest,
    true,
  );
  const sites: { start: number; end: number; text: string }[] = [];
  function visit(node: ts.Node, inside: boolean) {
    const selected =
      inside ||
      ((ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node)) &&
        node.name?.getText() === method);
    if (selected) {
      const text = edit(node);
      if (text !== null) {
        sites.push({ start: node.getStart(), end: node.getEnd(), text });
      }
    }
    ts.forEachChild(node, (child) => {
      visit(child, selected);
    });
  }
  visit(tree, false);
  const [site] = sites;
  assert.ok(
    site && sites.length === 1,
    "Fault setup for " + name + " matched " + sites.length + " sites",
  );
  const result = code.slice(0, site.start) + site.text + code.slice(site.end);
  assert.notEqual(code, result, "Inactive fault setup for " + name);
  return result;
}

// Give each mutation its own ESM module identities, including the fixtures
// that register schemas and bindings. Never modify source or dist on disk.
export async function mutant(fault: Fault) {
  const [name, file] = fault;
  const root = new URL("../../", import.meta.url).href;
  const suffix = "?fault=" + encodeURIComponent(name);
  const target = root + "dist/" + file + ".js" + suffix;
  let changed = false;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const result = next(specifier, context);
      const { url } = result;
      if (
        url.startsWith(root + "dist/") ||
        url.startsWith(root + "test/verification/") ||
        url === root + "test/score.ts" ||
        url === root + "test/fixtures.ts"
      ) {
        return { ...result, url: url + suffix };
      }
      return result;
    },
    load(url, context, next) {
      if (url !== target) {
        return next(url, context);
      }
      const code = readFileSync(new URL(url), "utf8");
      changed = true;
      return {
        format: "module",
        source: inject(code, fault),
        shortCircuit: true,
      };
    },
  });
  try {
    const runtime = await import("./runtime.ts");
    assert.ok(changed, "Mutation was not loaded");
    return runtime;
  } finally {
    hooks.deregister();
  }
}
