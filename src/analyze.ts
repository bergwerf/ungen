// Static Safety Analysis (The Conservative Safe Subset)
// =====================================================
// Decides whether a generator, wrapper, consumer, or callback can be inlined
// without changing JavaScript semantics. Whenever in doubt, returns ok: false.

import ts from 'typescript'
import * as ast from './ts/ast'
import * as dir from './ts/directive'
import * as sym from './ts/symbol'

// === Types ===

export interface Check {
  readonly ok: boolean
  readonly cross_module?: boolean
}

// === Public Safety Checks ===

export function check_generator(
  s: sym.State,
  decl: ts.FunctionLikeDeclaration,
  consumer_body?: ts.Node
): Check {
  if (!decl.asteriskToken || !decl.body || !ts.isBlock(decl.body)) return { ok: false }
  const base = check_fn(s, decl)
  if (!base.ok) return base

  const yields = count_safe_yields(decl.body)
  if (yields < 0) return { ok: false }
  if (consumer_body && yields > 1 && yields * ast.count_nodes(consumer_body) > s.options.max_duplication) {
    return { ok: false }
  }
  return base
}

export function check_wrapper(s: sym.State, decl: ts.FunctionLikeDeclaration): Check {
  if (decl.asteriskToken) return { ok: false }
  const ret = single_return(decl)
  if (!ret) return { ok: false }
  const base = check_fn(s, decl)
  if (!base.ok) return base

  const inner_call = extract_call(ret)
  const inner = inner_call ? sym.resolve_decl(s, inner_call.expression) : undefined
  if (!inner) return { ok: false }
  return inner.asteriskToken || has_for_of(inner.body, s.options.max_consumer_nodes)
    ? base
    : { ok: false }
}

export function check_consumer(
  s: sym.State,
  decl: ts.FunctionLikeDeclaration,
  args: readonly ts.Expression[]
): Check {
  if (decl.asteriskToken || !decl.body) return { ok: false }
  if (ast.count_nodes(decl.body) > s.options.max_consumer_nodes) return { ok: false }
  const base = check_fn(s, decl)
  if (!base.ok) return base

  const matches = decl.parameters.some(
    (p, i) =>
      Boolean(args[i]) &&
      ts.isIdentifier(p.name) &&
      is_inlinable_iterable(s, args[i]) &&
      consumed_once_by_for_of(decl.body!, p.name.text)
  )
  return matches ? base : { ok: false }
}

export function check_callback(s: sym.State, decl: ts.FunctionLikeDeclaration): Check {
  if (decl.asteriskToken || !decl.body || !single_return(decl)) return { ok: false }
  if (ast.count_nodes(decl.body) > s.options.max_consumer_nodes) return { ok: false }
  return check_fn(s, decl)
}

export function is_inlinable_iterable(s: sym.State, expr: ts.Expression): boolean {
  const e = ast.unwrap(expr)
  if (ts.isArrayLiteralExpression(e)) {
    return (
      e.elements.length > 0 &&
      e.elements.length <= 8 &&
      !e.elements.some(el => ts.isSpreadElement(el) || ts.isOmittedExpression(el)) &&
      e.elements.some(el => is_inlinable_iterable(s, el))
    )
  }
  if (!ts.isCallExpression(e)) return false
  const decl = sym.resolve_decl(s, e.expression)
  if (!decl) return false
  return decl.asteriskToken ? check_generator(s, decl).ok : check_wrapper(s, decl).ok
}

// === Core Safety Rules ===

function check_fn(s: sym.State, decl: ts.FunctionLikeDeclaration): Check {
  if (dir.is_decl_disabled(s.directives, decl) || !decl.body) return { ok: false }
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

function is_recursive(s: sym.State, target: ts.FunctionLikeDeclaration): boolean {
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
        const callee = sym.resolve_decl(s, n.expression)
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

// Statement-position yields outside `try`, or -1 if any yield is unsafe.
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
      if (in_try || !n.parent || !ts.isExpressionStatement(n.parent)) bad = true
      else {
        count++
        if (n.expression) walk(n.expression, in_try)
      }
      return
    }
    ts.forEachChild(n, c => walk(c, in_try))
  }
  walk(body, false)
  return bad ? -1 : count
}

function has_forbidden(body: ts.Node, params: readonly ts.ParameterDeclaration[]): boolean {
  let bad = false
  const walk = (n: ts.Node): void => {
    if (bad) return
    if (
      n.kind === ts.SyntaxKind.ThisKeyword ||
      n.kind === ts.SyntaxKind.SuperKeyword ||
      ts.isMetaProperty(n) ||
      ts.isWithStatement(n) ||
      ts.isAwaitExpression(n) ||
      (ts.isVariableDeclarationList(n) &&
        !(n.flags & ts.NodeFlags.Const) &&
        !(n.flags & ts.NodeFlags.Let)) ||
      (ts.isIdentifier(n) && (n.text === 'arguments' || n.text === 'eval') && !is_prop_key(n))
    ) {
      bad = true
      return
    }
    if (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n)) return
    ts.forEachChild(n, walk)
  }
  for (const p of params) if (p.initializer) walk(p.initializer)
  walk(body)
  return bad
}

function consumed_once_by_for_of(body: ts.Node, name: string): boolean {
  let uses = 0
  let bad = false
  const walk = (n: ts.Node, nested: boolean): void => {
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
    if (ts.isForStatement(n) || ts.isForInStatement(n) || ts.isWhileStatement(n) || ts.isDoStatement(n)) {
      return ts.forEachChild(n, c => walk(c, true))
    }
    if (ts.isIdentifier(n) && n.text === name && !is_prop_key(n)) bad = true
    else ts.forEachChild(n, c => walk(c, nested))
  }
  walk(body, false)
  return !bad && uses === 1
}

function is_cross_module_safe(s: sym.State, decl: ts.FunctionLikeDeclaration): boolean {
  const locals = ast.collect_declared_names(decl)
  let ok = true
  const walk = (n: ts.Node): void => {
    if (!ok || ts.isTypeNode(n)) return
    if (ts.isPropertyAccessExpression(n)) {
      const ns = s.checker.getSymbolAtLocation(n.expression)
      if (ns?.declarations?.some(ts.isNamespaceImport)) {
        if (sym.resolve_external_ref(s.checker, n) === 'unexportable') ok = false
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
    if (ts.isIdentifier(n) && !locals.has(n.text)) {
      if (sym.resolve_external_ref(s.checker, n) === 'unexportable') ok = false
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
  const s = decl.body.statements.length === 1 ? decl.body.statements[0] : undefined
  return s && ts.isReturnStatement(s) ? s.expression : undefined
}

function extract_call(expr: ts.Expression): ts.CallExpression | undefined {
  const e = ast.unwrap(expr)
  if (ts.isCallExpression(e)) return e
  if (ts.isPropertyAccessExpression(e)) {
    const inner = ast.unwrap(e.expression)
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

const is_prop_key = (id: ts.Identifier): boolean =>
  Boolean(
    id.parent &&
      ((ts.isPropertyAccessExpression(id.parent) && id.parent.name === id) ||
        (ts.isPropertyAssignment(id.parent) && id.parent.name === id) ||
        (ts.isMethodDeclaration(id.parent) && id.parent.name === id) ||
        (ts.isBindingElement(id.parent) && id.parent.propertyName === id))
  )
