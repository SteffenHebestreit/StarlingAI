/**
 * Call sites of a source file, read from its syntax tree (the TypeScript compiler API), for tests that pin the order
 * of start-up steps. Text positions are not enough: a call in a comment, a call wrapped in a try/catch that swallows
 * it, or the first textual occurrence being the wrong one all read as "present, in order". Here a call is a real call,
 * with the function that contains it, whether it is awaited, whether a try statement encloses it inside that function,
 * and whether it is a statement of that function's own body (not nested in a block).
 */
import ts from "typescript";

export interface CallSite {
  /** The callee as written, without arguments: "assertRequiredExtensions", "gateway.start", "startCoreExtensions". */
  callee: string;
  /** The last name of the callee ("start" for gateway.start). */
  name: string;
  /** The first argument when it is a string literal. */
  firstStringArg?: string;
  /** Source position of the call. */
  pos: number;
  /** Name of the nearest enclosing function ("main", "run", a const arrow's name), or "<module>". */
  fn: string;
  awaited: boolean;
  /** A try statement encloses the call inside its function (its catch may swallow a throw). */
  insideTry: boolean;
  /** The call's statement is a direct statement of its function's body block. */
  direct: boolean;
}

function functionName(node: ts.Node): string | null {
  if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node)) {
    return node.name ? node.name.getText() : "<anonymous>";
  }
  if (ts.isArrowFunction(node)) {
    const parent = node.parent;
    if (parent && ts.isVariableDeclaration(parent)) return parent.name.getText();
    return "<arrow>";
  }
  return null;
}

function calleeText(expression: ts.Expression): string {
  let e: ts.Expression = expression;
  while (ts.isParenthesizedExpression(e)) e = e.expression;
  if (ts.isPropertyAccessExpression(e)) {
    const target = e.expression;
    // (await import("...")).startCoreExtensions → "startCoreExtensions"
    const inner = ts.isParenthesizedExpression(target) || ts.isAwaitExpression(target) ? "" : `${calleeText(target)}.`;
    return `${inner}${e.name.getText()}`;
  }
  if (ts.isIdentifier(e)) return e.getText();
  return e.getText().slice(0, 60);
}

export function callSites(sourceText: string, fileName = "source.ts"): CallSite[] {
  const source = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const sites: CallSite[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      let fn = "<module>";
      let fnNode: ts.Node | null = null;
      let insideTry = false;
      for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
        const name = functionName(p);
        if (name !== null) {
          fn = name;
          fnNode = p;
          break;
        }
        if (ts.isTryStatement(p) && !(p.finallyBlock && isWithin(node, p.finallyBlock))) insideTry = true;
      }
      let up: ts.Node = node;
      while (up.parent && (ts.isAwaitExpression(up.parent) || ts.isParenthesizedExpression(up.parent))) up = up.parent;
      const awaited = ts.isAwaitExpression(node.parent) || (ts.isParenthesizedExpression(node.parent) && ts.isAwaitExpression(node.parent.parent));
      const statement = up.parent;
      const body = fnNode && (ts.isFunctionDeclaration(fnNode) || ts.isFunctionExpression(fnNode) || ts.isArrowFunction(fnNode) || ts.isMethodDeclaration(fnNode))
        ? fnNode.body
        : undefined;
      const direct = Boolean(statement && ts.isExpressionStatement(statement) && body && statement.parent === body);
      const first = node.arguments[0];
      const callee = calleeText(node.expression);
      sites.push({
        callee,
        name: callee.split(".").pop() ?? callee,
        ...(first && ts.isStringLiteralLike(first) ? { firstStringArg: first.text } : {}),
        pos: node.getStart(source),
        fn,
        awaited,
        insideTry,
        direct,
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return sites;
}

function isWithin(node: ts.Node, container: ts.Node): boolean {
  return node.getStart() >= container.getStart() && node.getEnd() <= container.getEnd();
}

/** The one call named `name` (optionally with this first string argument); throws when there are none or several. */
export function onlyCall(sites: readonly CallSite[], name: string, firstStringArg?: string): CallSite {
  const found = sites.filter((s) => s.name === name && (firstStringArg === undefined || s.firstStringArg === firstStringArg));
  if (found.length !== 1) throw new Error(`expected one call of ${name}${firstStringArg ? `("${firstStringArg}")` : ""}, found ${found.length}`);
  return found[0]!;
}

/** Calls of `callee` (exact callee text, e.g. "gateway.start") in function `fn`. */
export function callsOf(sites: readonly CallSite[], callee: string, fn?: string): CallSite[] {
  return sites.filter((s) => (s.callee === callee || s.name === callee) && (fn === undefined || s.fn === fn));
}
