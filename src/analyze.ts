// Static Safety Analysis
// ======================

import ts from 'typescript'
import * as ast from './ast'

// === Types ===

export interface Check {
  readonly ok: boolean
  readonly cross_module?: boolean
}

// === Generator & Callable Safety ===

export function check_generator(
  s: ast.State,
  decl: ts.FunctionLikeDeclaration,
  consumer_body?: ts.Node
): Check {
  if (!decl.asteriskToken || !decl.body || !ts.isBlock(decl.body)) {
    return { ok: false }
  }
  const base = check_fn(s, decl)
  if (!base.ok) return base
  const yields = count_safe_yields(decl.body)
  if (yields < 0) return { ok: false }
  if (
    consumer_body &&
    yields > 1 &&
    yields * ast.count_nodes(consumer_body) > s.options.max_duplication
  ) {
    return { ok: false }
  }
  return base
}

export function check_wrapper(
  s: ast.State,
  decl: ts.FunctionLikeDeclaration
): Check {
  if (decl.asteriskToken) return { ok: false }
  const ret = single_return(decl)
  if (!ret) return { ok: false }
  const base = check_fn(s, decl)
  if (!base.ok) return base

  const inner_call = extract_call(ret)
  if (!inner_call) return { ok: false }
  const inner = ast.resolve_decl(s, inner_call.expression)
  if (!inner) return { ok: false }
  return inner.asteriskToken || has_for_of(inner.body, s.options.max_consumer_nodes)
    ? base
    : { ok: false }
}

export function check_consumer(
  s: ast.State,
  decl: ts.FunctionLikeDeclaration,
  args: readonly ts.Expression[]
): Check {
  if (decl.asteriskToken || !decl.body) return { ok: false }
  if (ast.count_nodes(decl.body) > s.options.max_consumer_nodes) return { ok: false }
  const base = check_fn(s, decl)
  if (!base.ok) return base

  for (let i = 0; i < decl.parameters.length; i++) {
    const p = decl.parameters[i]
    if (
      args[i] &&
      ts.isIdentifier(p.name) &&
      is_inlinable_iterable(s, args[i]) &&
      is_single_top_for_of_param(decl.body, p.name.text)
    ) {
      return base
    }
  }
  return { ok: false }
}

export function check_callback(
  s: ast.State,
  decl: ts.FunctionLikeDeclaration
): Check {
  if (decl.asteriskToken || !decl.body) return { ok: false }
  if (ast.count_nodes(decl.body) > s.options.max_consumer_nodes) return { ok: false }
  if (!single_return(decl)) return { ok: false }
  return check_fn(s, decl)
}

// === Iterable & Parameter Queries ===

export function is_inlinable_iterable(s: ast.State, expr: ts.Expression): boolean {
  const u = ast.unwrap(expr)
  if (ts.isArrayLiteralExpression(u)) {
    return (
      u.elements.length > 0 &&
      u.elements.length <= 8 &&
      !u.elements.some(e => ts.isSpreadElement(e) || ts.isOmittedExpression(e)) &&
      u.elements.some(e => is_inlinable_iterable(s, e))
    )
  }
  if (!ts.isCallExpression(u)) return false
  const decl = ast.resolve_decl(s, u.expression)
  if (!decl) return false
  return decl.asteriskToken ? check_generator(s, decl).ok : check_wrapper(s, decl).ok
}

// True iff `name` is consumed once as a non-loop-nested `for...of` target,
// guaranteeing single-exhaustion semantics for generators.
export function is_single_top_for_of_param(body: ts.Node, name: string): boolean {
  let uses = 0
  let bad = false

  function walk(n: ts.Node, nested: boolean): void {
    if (bad) return
    if (ts.isFunctionLike(n)) {
      if (ast.collect_value_refs(n).has(name)) bad = true
      return
    }
    if (ts.isForOfStatement(n)) {
      const target = ast.unwrap(n.expression)
      if (ts.isIdentifier(target) && target.text === name) {
        if (nested) bad = true
        else {
          uses++
          walk(n.statement, true)
        }
        return
      }
      walk(n.expression, nested)
      walk(n.statement, true)
      return
    }
    if (
      ts.isForStatement(n) ||
      ts.isForInStatement(n) ||
      ts.isWhileStatement(n) ||
      ts.isDoStatement(n)
    ) {
      ts.forEachChild(n, c => walk(c, true))
      return
    }
    if (ts.isIdentifier(n) && n.text === name && !is_prop_key(n)) {
      bad = true
      return
    }
    ts.forEachChild(n, c => walk(c, nested))
  }

  walk(body, false)
  return !bad && uses === 1
}

// === Shared Function Safety Checks ===

function check_fn(s: ast.State, decl: ts.FunctionLikeDeclaration): Check {
  if (ast.is_decl_disabled(s, decl) || !decl.body) return { ok: false }
  const mods = ts.canHaveModifiers(decl) ? ts.getModifiers(decl) : undefined
  if (mods?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword)) return { ok: false }
  if (s.inline_stack.has(decl) || is_recursive(s, decl)) return { ok: false }
  if (s.active_depth >= s.options.max_inline_depth) return { ok: false }
  if (has_forbidden(decl.body, decl.parameters)) return { ok: false }

  const sf = ast.is_original(decl) ? decl.getSourceFile() : undefined
  const cross_module = Boolean(sf && sf.fileName !== s.source_file.fileName)
  if (cross_module && !is_cross_module_safe(s, decl)) return { ok: false }
  return { ok: true, cross_module }
}

function is_recursive(s: ast.State, target: ts.FunctionLikeDeclaration): boolean {
  const hit = s.recursive_cache.get(target)
  if (hit !== undefined) return hit

  const seen = new Set<ts.FunctionLikeDeclaration>()
  const stack: ts.FunctionLikeDeclaration[] = [target]
  let found = false

  while (stack.length > 0 && !found) {
    const cur = stack.pop()!
    if (!cur.body) continue
    const scan = (n: ts.Node): void => {
      if (found) return
      if (ts.isCallExpression(n)) {
        const callee = ast.resolve_decl(s, n.expression)
        if (callee === target) found = true
        else if (callee && !seen.has(callee)) {
          seen.add(callee)
          stack.push(callee)
        }
      }
      if (!found) ts.forEachChild(n, scan)
    }
    scan(cur.body)
  }

  s.recursive_cache.set(target, found)
  return found
}

// Counts statement-position yields outside `try`, or -1 if any yield is unsafe.
function count_safe_yields(body: ts.Block): number {
  let count = 0
  let bad = false
  const walk = (n: ts.Node, in_try: boolean): void => {
    if (bad || ts.isFunctionLike(n)) return
    if (ts.isTryStatement(n)) {
      walk(n.tryBlock, true)
      if (n.catchClause) walk(n.catchClause, in_try)
      if (n.finallyBlock) walk(n.finallyBlock, in_try)
      return
    }
    if (ts.isYieldExpression(n)) {
      if (in_try || !n.parent || !ts.isExpressionStatement(n.parent)) {
        bad = true
        return
      }
      count++
      if (n.expression) walk(n.expression, in_try)
      return
    }
    ts.forEachChild(n, c => walk(c, in_try))
  }
  walk(body, false)
  return bad ? -1 : count
}

function has_forbidden(
  body: ts.Node,
  params: readonly ts.ParameterDeclaration[]
): boolean {
  let found = false
  const walk = (n: ts.Node): void => {
    if (found) return
    if (
      n.kind === ts.SyntaxKind.ThisKeyword ||
      n.kind === ts.SyntaxKind.SuperKeyword ||
      ts.isMetaProperty(n) ||
      ts.isWithStatement(n) ||
      ts.isAwaitExpression(n) ||
      (ts.isVariableDeclarationList(n) &&
        !(n.flags & ts.NodeFlags.Const) &&
        !(n.flags & ts.NodeFlags.Let)) ||
      (ts.isIdentifier(n) &&
        (n.text === 'arguments' || n.text === 'eval') &&
        !is_prop_key(n))
    ) {
      found = true
      return
    }
    if (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n)) return
    ts.forEachChild(n, walk)
  }
  for (const p of params) if (p.initializer) walk(p.initializer)
  walk(body)
  return found
}

function is_cross_module_safe(
  s: ast.State,
  decl: ts.FunctionLikeDeclaration
): boolean {
  const locals = ast.collect_declared_names(decl)
  let ok = true
  const walk = (n: ts.Node): void => {
    if (!ok || ts.isTypeNode(n)) return
    if (ts.isPropertyAccessExpression(n)) {
      const sym = s.checker.getSymbolAtLocation(n.expression)
      if (sym?.declarations?.some(ts.isNamespaceImport)) {
        if (ast.resolve_external_ref(s.checker, n) === 'unexportable') ok = false
        return
      }
      return walk(n.expression)
    }
    if (ts.isPropertyAssignment(n)) {
      if (ts.isComputedPropertyName(n.name)) walk(n.name.expression)
      return walk(n.initializer)
    }
    if (ts.isLabeledStatement(n)) return walk(n.statement)
    if (ts.isBreakStatement(n) || ts.isContinueStatement(n)) return
    if (ts.isVariableDeclaration(n) || ts.isParameter(n)) {
      if (n.initializer) walk(n.initializer)
      return
    }
    if (ts.isIdentifier(n)) {
      if (!locals.has(n.text) && ast.resolve_external_ref(s.checker, n) === 'unexportable') {
        ok = false
      }
      return
    }
    ts.forEachChild(n, walk)
  }
  for (const p of decl.parameters) if (p.initializer) walk(p.initializer)
  if (decl.body) walk(decl.body)
  return ok
}

// === Helpers ===

function single_return(decl: ts.FunctionLikeDeclaration): ts.Expression | undefined {
  if (!decl.body) return undefined
  if (!ts.isBlock(decl.body)) return decl.body
  if (decl.body.statements.length !== 1) return undefined
  const s = decl.body.statements[0]
  return ts.isReturnStatement(s) ? s.expression : undefined
}

function extract_call(expr: ts.Expression): ts.CallExpression | undefined {
  const u = ast.unwrap(expr)
  if (ts.isCallExpression(u)) return u
  if (ts.isPropertyAccessExpression(u)) {
    const inner = ast.unwrap(u.expression)
    if (ts.isCallExpression(inner)) return inner
  }
  return undefined
}

function has_for_of(body: ts.Node | undefined, max: number): boolean {
  if (!body || ast.count_nodes(body) > max) return false
  let found = false
  const scan = (n: ts.Node): void => {
    if (found || ts.isFunctionLike(n)) return
    if (ts.isForOfStatement(n)) found = true
    else ts.forEachChild(n, scan)
  }
  scan(body)
  return found
}

function is_prop_key(id: ts.Identifier): boolean {
  const p = id.parent
  if (!p) return false
  return (
    (ts.isPropertyAccessExpression(p) && p.name === id) ||
    (ts.isPropertyAssignment(p) && p.name === id) ||
    (ts.isMethodDeclaration(p) && p.name === id) ||
    (ts.isBindingElement(p) && p.propertyName === id)
  )
}
