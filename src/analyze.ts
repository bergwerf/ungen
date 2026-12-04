// Static Safety Analysis
// ======================

import ts from 'typescript'
import * as scope from './scope'

// === Types ===

export interface Analysis_Result {
  readonly ok: boolean
  readonly reason?: string
  readonly yield_count?: number
  readonly cross_module?: boolean
}

// === Generator Safety Analysis ===

export function check_inlinable_generator(
  state: scope.Transform_State,
  decl: ts.FunctionLikeDeclaration,
  consumer_body?: ts.Node
): Analysis_Result {
  if (scope.is_decl_disabled(state, decl)) {
    return { ok: false, reason: 'disabled by directive' }
  }
  if (!decl.asteriskToken || !decl.body || !ts.isBlock(decl.body)) {
    return { ok: false, reason: 'not a generator block' }
  }
  if (is_async_fn(decl)) {
    return { ok: false, reason: 'async generator' }
  }
  if (state.inline_stack.has(decl) || is_recursive_function(state, decl)) {
    return { ok: false, reason: 'recursive generator' }
  }
  if (state.active_depth >= state.options.max_inline_depth) {
    return { ok: false, reason: 'max inline depth exceeded' }
  }

  const forbidden = find_forbidden_construct(decl.body, decl.parameters)
  if (forbidden) {
    return { ok: false, reason: forbidden }
  }

  const yield_check = check_yield_positions(decl.body)
  if (!yield_check.ok) {
    return yield_check
  }

  const cross_module = is_cross_module(state, decl)
  if (cross_module) {
    const ext = check_cross_module_safety(state, decl)
    if (!ext.ok) return ext
  }

  const yield_count = yield_check.yield_count ?? 0
  if (consumer_body && yield_count > 1) {
    const body_size = scope.count_ast_nodes(consumer_body)
    if (yield_count * body_size > state.options.max_duplication) {
      return { ok: false, reason: 'duplication budget exceeded' }
    }
  }

  return { ok: true, yield_count, cross_module }
}

// === Pass-Through Wrapper Analysis ===

// Detects single-return wrappers like `cycle(a) { return steps(a, true) }`
// or `sum(a) { return reduce(a, (x, y) => x + y, 0) }`.
export function check_passthrough_wrapper(
  state: scope.Transform_State,
  decl: ts.FunctionLikeDeclaration
): { ok: boolean; return_expr?: ts.Expression; cross_module?: boolean } {
  if (scope.is_decl_disabled(state, decl)) {
    return { ok: false }
  }
  if (decl.asteriskToken || is_async_fn(decl) || !decl.body) {
    return { ok: false }
  }
  if (state.inline_stack.has(decl) || is_recursive_function(state, decl)) {
    return { ok: false }
  }
  if (state.active_depth >= state.options.max_inline_depth) return { ok: false }
  if (decl.parameters.some(p => p.dotDotDotToken || p.initializer)) {
    return { ok: false }
  }

  let return_expr: ts.Expression | undefined
  if (ts.isBlock(decl.body)) {
    if (decl.body.statements.length !== 1) return { ok: false }
    const only = decl.body.statements[0]
    if (!ts.isReturnStatement(only) || !only.expression) return { ok: false }
    return_expr = only.expression
  } else {
    return_expr = decl.body
  }

  const forbidden = find_forbidden_construct(decl.body, decl.parameters)
  if (forbidden) return { ok: false }

  const cross_module = is_cross_module(state, decl)
  if (cross_module && !check_cross_module_safety(state, decl).ok) {
    return { ok: false }
  }

  // Only treat as wrapper if it directly returns a call to a generator,
  // another wrapper, or a consumer (or optional chain around one like argmin).
  const target_call = extract_wrapper_target_call(return_expr)
  if (!target_call) return { ok: false }
  const inner_decl = scope.get_resolved_decl(state, target_call.expression)
  if (!inner_decl) return { ok: false }

  if (
    inner_decl.asteriskToken ||
    is_consumer_candidate(state, inner_decl)
  ) {
    return { ok: true, return_expr, cross_module }
  }
  return { ok: false }
}

// === Consumer Reduction Analysis ===

export function check_inlinable_consumer(
  state: scope.Transform_State,
  decl: ts.FunctionLikeDeclaration,
  args: readonly ts.Expression[]
): Analysis_Result {
  if (scope.is_decl_disabled(state, decl)) {
    return { ok: false, reason: 'disabled by directive' }
  }
  if (decl.asteriskToken || is_async_fn(decl) || !decl.body) {
    return { ok: false, reason: 'not a plain function' }
  }
  if (state.inline_stack.has(decl) || is_recursive_function(state, decl)) {
    return { ok: false, reason: 'recursive consumer' }
  }
  if (state.active_depth >= state.options.max_inline_depth) {
    return { ok: false, reason: 'max inline depth exceeded' }
  }
  if (scope.count_ast_nodes(decl.body) > state.options.max_consumer_nodes) {
    return { ok: false, reason: 'consumer too large' }
  }

  const forbidden = find_forbidden_construct(decl.body, decl.parameters)
  if (forbidden) {
    return { ok: false, reason: forbidden }
  }

  // Must have at least one parameter bound to an inlinable generator argument
  // AND consumed via `for...of` inside `decl.body`.
  let matches_for_of_param = false
  for (let i = 0; i < decl.parameters.length; i++) {
    const param = decl.parameters[i]
    if (!ts.isIdentifier(param.name)) continue
    const arg = args[i]
    if (!arg) continue
    if (!is_inlinable_iterable_expr(state, arg)) continue
    if (param_consumed_by_for_of(decl.body, param.name.text)) {
      matches_for_of_param = true
      break
    }
  }
  if (!matches_for_of_param) {
    return { ok: false, reason: 'no inlinable iterable parameter consumed by for-of' }
  }

  const cross_module = is_cross_module(state, decl)
  if (cross_module) {
    const ext = check_cross_module_safety(state, decl)
    if (!ext.ok) return ext
  }

  return { ok: true, cross_module }
}

export function is_inlinable_iterable_expr(
  state: scope.Transform_State,
  expr: ts.Expression
): boolean {
  const u = scope.unwrap_parens(expr)
  if (ts.isArrayLiteralExpression(u)) {
    return (
      u.elements.length > 0 &&
      u.elements.length <= 8 &&
      !u.elements.some(e => ts.isSpreadElement(e) || ts.isOmittedExpression(e)) &&
      u.elements.some(e => is_inlinable_iterable_expr(state, e))
    )
  }
  if (!ts.isCallExpression(u)) return false
  const decl = scope.get_resolved_decl(state, u.expression)
  if (!decl) return false
  if (decl.asteriskToken) {
    return check_inlinable_generator(state, decl).ok
  }
  const wrap = check_passthrough_wrapper(state, decl)
  return wrap.ok
}

// Checks that `param_name` is used at most once, strictly as the iterable of
// a single top-level (non-loop-nested, non-closure-nested) `for...of`.
// This guarantees substituting a generator call preserves single-exhaustion.
export function is_single_top_level_for_of_param(
  body: ts.Node,
  param_name: string
): boolean {
  let uses = 0
  let invalid = false

  function visit(node: ts.Node, inside_loop_or_fn: boolean): void {
    if (invalid) return
    if (ts.isFunctionLike(node)) {
      if (mentions_identifier(node, param_name)) invalid = true
      return
    }
    if (ts.isForOfStatement(node)) {
      const target = scope.unwrap_parens(node.expression)
      if (ts.isIdentifier(target) && target.text === param_name) {
        if (inside_loop_or_fn) {
          invalid = true
          return
        }
        uses++
        visit(node.statement, true)
        return
      }
      visit(node.expression, inside_loop_or_fn)
      visit(node.statement, true)
      return
    }
    if (
      ts.isForStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isDoStatement(node)
    ) {
      ts.forEachChild(node, c => visit(c, true))
      return
    }
    if (ts.isIdentifier(node) && node.text === param_name && !is_property_key(node)) {
      invalid = true
      return
    }
    ts.forEachChild(node, c => visit(c, inside_loop_or_fn))
  }

  visit(body, false)
  return !invalid && uses === 1
}

// === Callback Beta-Reduction Safety ===

export function check_inlinable_callback(
  state: scope.Transform_State,
  decl: ts.FunctionLikeDeclaration
): Analysis_Result {
  if (scope.is_decl_disabled(state, decl)) {
    return { ok: false, reason: 'disabled by directive' }
  }
  if (decl.asteriskToken || is_async_fn(decl) || !decl.body) {
    return { ok: false, reason: 'not a plain callback' }
  }
  if (state.inline_stack.has(decl) || is_recursive_function(state, decl)) {
    return { ok: false, reason: 'recursive callback' }
  }
  if (scope.count_ast_nodes(decl.body) > state.options.max_consumer_nodes) {
    return { ok: false, reason: 'callback too large' }
  }
  const forbidden = find_forbidden_construct(decl.body, decl.parameters)
  if (forbidden) {
    return { ok: false, reason: forbidden }
  }
  const cross_module = is_cross_module(state, decl)
  if (cross_module) {
    const ext = check_cross_module_safety(state, decl)
    if (!ext.ok) return ext
  }
  return { ok: true, cross_module }
}

// === Static Recursion Check ===

export function is_recursive_function(
  state: scope.Transform_State,
  target: ts.FunctionLikeDeclaration
): boolean {
  const cached = state.recursive_cache.get(target)
  if (cached !== undefined) return cached

  const visited = new Set<ts.FunctionLikeDeclaration>()
  const stack: ts.FunctionLikeDeclaration[] = [target]
  let recursive = false

  while (stack.length > 0 && !recursive) {
    const cur = stack.pop()!
    if (!cur.body) continue

    function scan(node: ts.Node): void {
      if (recursive) return
      if (ts.isCallExpression(node)) {
        const callee = scope.get_resolved_decl(state, node.expression)
        if (callee) {
          if (callee === target) {
            recursive = true
            return
          }
          if (!visited.has(callee)) {
            visited.add(callee)
            stack.push(callee)
          }
        }
      }
      ts.forEachChild(node, scan)
    }

    scan(cur.body)
  }

  state.recursive_cache.set(target, recursive)
  return recursive
}

// === Helpers ===

function is_async_fn(decl: ts.FunctionLikeDeclaration): boolean {
  const mods = ts.canHaveModifiers(decl) ? ts.getModifiers(decl) : undefined
  return Boolean(mods?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword))
}

function is_cross_module(
  state: scope.Transform_State,
  decl: ts.FunctionLikeDeclaration
): boolean {
  if (!scope.is_original_node(decl)) return false
  const sf = decl.getSourceFile()
  return Boolean(sf) && sf.fileName !== state.source_file.fileName
}

function is_consumer_candidate(
  state: scope.Transform_State,
  decl: ts.FunctionLikeDeclaration
): boolean {
  if (decl.asteriskToken || is_async_fn(decl) || !decl.body) return false
  if (scope.count_ast_nodes(decl.body) > state.options.max_consumer_nodes) {
    return false
  }
  let has_for_of = false
  function visit(n: ts.Node): void {
    if (has_for_of) return
    if (ts.isFunctionLike(n)) return
    if (ts.isForOfStatement(n)) {
      has_for_of = true
      return
    }
    ts.forEachChild(n, visit)
  }
  visit(decl.body)
  return has_for_of
}

function extract_wrapper_target_call(
  expr: ts.Expression
): ts.CallExpression | undefined {
  const u = scope.unwrap_parens(expr)
  if (ts.isCallExpression(u)) return u
  if (ts.isPropertyAccessExpression(u)) {
    const inner = scope.unwrap_parens(u.expression)
    if (ts.isCallExpression(inner)) return inner
  }
  return undefined
}

function find_forbidden_construct(
  body: ts.Node,
  params: readonly ts.ParameterDeclaration[]
): string | undefined {
  let found: string | undefined

  function visit(node: ts.Node): void {
    if (found) return
    if (node.kind === ts.SyntaxKind.ThisKeyword) {
      found = 'references this'
      return
    }
    if (node.kind === ts.SyntaxKind.SuperKeyword) {
      found = 'references super'
      return
    }
    if (ts.isMetaProperty(node)) {
      found = 'uses meta property'
      return
    }
    if (ts.isWithStatement(node)) {
      found = 'uses with statement'
      return
    }
    if (ts.isAwaitExpression(node)) {
      found = 'uses await'
      return
    }
    if (ts.isVariableDeclarationList(node)) {
      if (
        !(node.flags & ts.NodeFlags.Const) &&
        !(node.flags & ts.NodeFlags.Let)
      ) {
        found = 'uses var declaration'
        return
      }
    }
    if (ts.isIdentifier(node)) {
      if (node.text === 'arguments' && !is_property_key(node)) {
        found = 'references arguments'
        return
      }
      if (node.text === 'eval' && !is_property_key(node)) {
        found = 'references eval'
        return
      }
    }
    // Nested regular functions have their own `this`/`arguments`, EXCEPT
    // arrow functions inherit `this`/`arguments` from the enclosing function!
    if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) {
      return
    }
    ts.forEachChild(node, visit)
  }

  for (const p of params) {
    if (p.initializer) visit(p.initializer)
  }
  visit(body)
  return found
}

function is_property_key(id: ts.Identifier): boolean {
  const parent = id.parent
  if (!parent) return false
  if (ts.isPropertyAccessExpression(parent) && parent.name === id) return true
  if (ts.isPropertyAssignment(parent) && parent.name === id) return true
  if (ts.isMethodDeclaration(parent) && parent.name === id) return true
  if (ts.isBindingElement(parent) && parent.propertyName === id) return true
  return false
}

function check_yield_positions(body: ts.Block): Analysis_Result {
  let yield_count = 0
  let error: string | undefined

  function visit(node: ts.Node, in_try_block: boolean): void {
    if (error) return
    if (ts.isFunctionLike(node)) return

    if (ts.isTryStatement(node)) {
      visit(node.tryBlock, true)
      if (node.catchClause) visit(node.catchClause, in_try_block)
      if (node.finallyBlock) visit(node.finallyBlock, in_try_block)
      return
    }

    if (ts.isYieldExpression(node)) {
      if (in_try_block) {
        error = 'yield inside try block'
        return
      }
      if (!node.parent || !ts.isExpressionStatement(node.parent)) {
        error = 'yield not in statement position'
        return
      }
      yield_count++
      if (node.expression) {
        // Ensure no nested yield inside the yielded expression itself.
        visit(node.expression, in_try_block)
      }
      return
    }

    ts.forEachChild(node, child => visit(child, in_try_block))
  }

  visit(body, false)
  if (error) return { ok: false, reason: error }
  return { ok: true, yield_count }
}

function param_consumed_by_for_of(body: ts.Node, param_name: string): boolean {
  let consumed = false
  let escaped = false
  let uses = 0

  function visit(node: ts.Node): void {
    if (escaped) return
    if (ts.isFunctionLike(node)) {
      // Capturing iterable param inside a nested closure counts as escaping.
      if (mentions_identifier(node, param_name)) {
        escaped = true
      }
      return
    }
    if (ts.isForOfStatement(node)) {
      const target = scope.unwrap_parens(node.expression)
      if (ts.isIdentifier(target) && target.text === param_name) {
        consumed = true
        uses++
        visit(node.statement)
        return
      }
    }
    if (ts.isIdentifier(node) && node.text === param_name && !is_property_key(node)) {
      escaped = true
      return
    }
    ts.forEachChild(node, visit)
  }

  visit(body)
  return consumed && !escaped && uses === 1
}

function mentions_identifier(root: ts.Node, name: string): boolean {
  let found = false
  function visit(n: ts.Node): void {
    if (found) return
    if (ts.isIdentifier(n) && n.text === name && !is_property_key(n)) {
      found = true
      return
    }
    ts.forEachChild(n, visit)
  }
  visit(root)
  return found
}

function check_cross_module_safety(
  state: scope.Transform_State,
  decl: ts.FunctionLikeDeclaration
): Analysis_Result {
  if (!decl.body) return { ok: false, reason: 'missing body' }
  const local_names = scope.collect_declared_names(decl)
  let error: string | undefined

  function visit(node: ts.Node): void {
    if (error) return
    if (ts.isTypeNode(node)) return
    if (ts.isPropertyAccessExpression(node)) {
      // Check namespace import access like `ord.map` as a single reference.
      const obj_sym = state.checker.getSymbolAtLocation(node.expression)
      const is_ns =
        obj_sym?.declarations?.some(d => ts.isNamespaceImport(d)) ?? false
      if (is_ns) {
        const ref = scope.resolve_external_ref(state.checker, node)
        if (ref === 'unexportable') {
          error = `unexportable cross-module symbol ${node.getText()}`
        }
        return
      }
      visit(node.expression)
      return
    }
    if (ts.isPropertyAssignment(node)) {
      if (ts.isComputedPropertyName(node.name)) visit(node.name.expression)
      visit(node.initializer)
      return
    }
    if (ts.isLabeledStatement(node)) {
      visit(node.statement)
      return
    }
    if (ts.isBreakStatement(node) || ts.isContinueStatement(node)) return
    if (ts.isVariableDeclaration(node)) {
      if (node.initializer) visit(node.initializer)
      return
    }
    if (ts.isParameter(node)) {
      if (node.initializer) visit(node.initializer)
      return
    }
    if (ts.isIdentifier(node)) {
      if (local_names.has(node.text)) return
      const ref = scope.resolve_external_ref(state.checker, node)
      if (ref === 'unexportable') {
        error = `unexportable cross-module symbol ${node.text}`
      }
      return
    }
    ts.forEachChild(node, visit)
  }

  for (const p of decl.parameters) {
    if (p.initializer) visit(p.initializer)
  }
  visit(decl.body)
  if (error) return { ok: false, reason: error }
  return { ok: true }
}
