// Unified Generator, Consumer, Wrapper, and Callback Inliner
// ==========================================================

import ts from 'typescript'
import * as analyze from './analyze'
import * as ast from './ast'

const f = ts.factory
const fresh_re = /^_[a-zA-Z0-9_]+_\d+$/

// === Main Inlining Pass ===

export function inline_pass(sf: ts.SourceFile, s: ast.State): ts.SourceFile {
  function visit(node: ts.Node): ts.Node {
    if (s.disabled_nodes.has(node)) return node

    if (ts.isBlock(node)) return f.updateBlock(node, visit_stmts(node.statements))
    if (ts.isCaseClause(node)) {
      return f.updateCaseClause(
        node,
        visit(node.expression) as ts.Expression,
        visit_stmts(node.statements)
      )
    }
    if (ts.isDefaultClause(node)) {
      return f.updateDefaultClause(node, visit_stmts(node.statements))
    }

    if (
      ts.isLabeledStatement(node) &&
      ts.isForOfStatement(node.statement) &&
      !s.disabled_nodes.has(node.statement)
    ) {
      const next = try_inline_for_of(node.statement, node.label.text, s)
      if (next) {
        s.changed = true
        return visit(next)
      }
    }

    if (ts.isForOfStatement(node)) {
      const next = try_inline_for_of(node, undefined, s)
      if (next) {
        s.changed = true
        return visit(next)
      }
    }

    if (ts.isArrayLiteralExpression(node)) {
      const lowered = try_lower_spread(node, s)
      if (lowered) {
        s.changed = true
        return visit(lowered)
      }
    }

    if (ts.isCallExpression(node)) {
      const call = ts.visitEachChild(node, visit, undefined) as ts.CallExpression
      ast.copy_meta(node, call, s)
      const inlined = try_inline_call(call, s)
      if (inlined) {
        s.changed = true
        return inlined
      }
      return call
    }

    const updated = ts.visitEachChild(node, visit, undefined)
    ast.copy_meta(node, updated, s)
    return updated
  }

  function visit_stmts(stmts: readonly ts.Statement[]): ts.Statement[] {
    const list = fold_single_use_generators(stmts, s)
    for (const st of list) register_fresh_fn(st, s)
    return list.map(stmt =>
      s.disabled_nodes.has(stmt) ? stmt : (visit(stmt) as ts.Statement)
    )
  }

  return f.updateSourceFile(sf, visit_stmts(sf.statements))
}

// === Unified Call Inlining (Wrappers, Consumers, and Callbacks -> IIFE) ===

function try_inline_call(
  call: ts.CallExpression,
  s: ast.State
): ts.Expression | undefined {
  if (call.arguments.some(ts.isSpreadElement)) return undefined

  const decl = ast.resolve_decl(s, call.expression)
  if (decl) {
    const wrap = analyze.check_wrapper(s, decl)
    if (wrap.ok) {
      s.stats.wrappers_inlined++
      return inline_as_iife(decl, call.arguments, Boolean(wrap.cross_module), s)
    }
    const cons = analyze.check_consumer(s, decl, call.arguments)
    if (cons.ok) {
      s.stats.consumers_inlined++
      return inline_as_iife(decl, call.arguments, Boolean(cons.cross_module), s)
    }
  }

  const u = ast.unwrap(call.expression)
  const cb =
    ts.isArrowFunction(u) || ts.isFunctionExpression(u)
      ? u
      : ts.isIdentifier(u)
        ? s.var_func.get(u.text)
        : undefined
  if (cb && !cb.asteriskToken) {
    const chk = analyze.check_callback(s, cb)
    if (chk.ok) {
      s.stats.callbacks_inlined++
      return inline_as_iife(cb, call.arguments, Boolean(chk.cross_module), s)
    }
  }
  return undefined
}

function inline_as_iife(
  decl: ts.FunctionLikeDeclaration,
  args: readonly ts.Expression[],
  cross_module: boolean,
  s: ast.State
): ts.Expression {
  const { stmts: binds, var_map, iter_map } = bind_params(decl, args, cross_module, s)
  s.inline_stack.add(decl)
  s.active_depth++
  try {
    let body = ast.rewrite_ast(decl.body!, s, {
      var_map,
      label_map: fresh_labels(decl.body!, s),
      cross_module
    })
    if (iter_map.size > 0) body = replace_for_of_targets(body, iter_map, s)
    const stmts = ts.isBlock(body) ? body.statements : [f.createReturnStatement(body)]
    return ast.iife_expr([...binds, ...stmts])
  } finally {
    s.inline_stack.delete(decl)
    s.active_depth--
  }
}

// === Generator & Array Literal `for...of` Inlining ===

function try_inline_for_of(
  stmt: ts.ForOfStatement,
  loop_label: string | undefined,
  s: ast.State
): ts.Statement | undefined {
  if (stmt.awaitModifier) return undefined
  const iter = ast.unwrap(stmt.expression)

  if (ts.isArrayLiteralExpression(iter)) {
    if (
      !analyze.is_inlinable_iterable(s, iter) ||
      !iter.elements.every(args_side_effect_free) ||
      iter.elements.length * ast.count_nodes(stmt.statement) > s.options.max_duplication
    ) {
      return undefined
    }
    const g = ast.fresh(s, 'g')
    return f.createLabeledStatement(
      ast.id(g),
      f.createBlock(
        iter.elements.map(e => splice_body(e, stmt.initializer, stmt.statement, g, loop_label, s)),
        true
      )
    )
  }

  if (!ts.isCallExpression(iter) || iter.arguments.some(ts.isSpreadElement)) return undefined
  const decl = ast.resolve_decl(s, iter.expression)
  if (!decl) return undefined

  if (!decl.asteriskToken) {
    const wrapped = try_inline_call(iter, s)
    if (!wrapped) return undefined
    const next = f.updateForOfStatement(
      stmt,
      stmt.awaitModifier,
      stmt.initializer,
      wrapped,
      stmt.statement
    )
    return loop_label ? f.createLabeledStatement(ast.id(loop_label), next) : next
  }

  const chk = analyze.check_generator(s, decl, stmt.statement)
  if (!chk.ok) {
    s.stats.sites_skipped++
    return undefined
  }

  const { stmts: binds, var_map, iter_map } = bind_params(
    decl,
    iter.arguments,
    Boolean(chk.cross_module),
    s
  )

  s.inline_stack.add(decl)
  s.active_depth++
  try {
    const g = ast.fresh(s, 'g')
    let cloned = ast.rewrite_ast(decl.body as ts.Block, s, {
      var_map,
      label_map: fresh_labels(decl.body!, s),
      cross_module: chk.cross_module
    })
    if (iter_map.size > 0) cloned = replace_for_of_targets(cloned, iter_map, s)

    const body = rewrite_yields(
      cloned.statements,
      stmt.initializer,
      stmt.statement,
      g,
      loop_label,
      s
    )
    s.stats.generators_inlined++
    return f.createLabeledStatement(ast.id(g), f.createBlock([...binds, ...body], true))
  } finally {
    s.inline_stack.delete(decl)
    s.active_depth--
  }
}

function rewrite_yields(
  stmts: readonly ts.Statement[],
  loop_init: ts.ForInitializer,
  consumer_body: ts.Statement,
  gen_label: string,
  consumer_label: string | undefined,
  s: ast.State
): ts.Statement[] {
  const visit = (n: ts.Node): ts.Node => {
    if (ts.isFunctionLike(n)) return n
    if (ts.isReturnStatement(n)) {
      const brk = f.createBreakStatement(ast.id(gen_label))
      return n.expression && !ast.is_pure_expr(n.expression)
        ? f.createBlock([f.createExpressionStatement(n.expression), brk], true)
        : brk
    }
    if (ts.isExpressionStatement(n) && ts.isYieldExpression(n.expression)) {
      const y = n.expression
      if (y.asteriskToken && y.expression) {
        const sub = ast.fresh(s, 'y')
        return f.createForOfStatement(
          undefined,
          f.createVariableDeclarationList([f.createVariableDeclaration(ast.id(sub))], ts.NodeFlags.Const),
          y.expression,
          splice_body(ast.id(sub), loop_init, consumer_body, gen_label, consumer_label, s)
        )
      }
      return splice_body(
        y.expression ?? ast.id('undefined'),
        loop_init,
        consumer_body,
        gen_label,
        consumer_label,
        s
      )
    }
    return ts.visitEachChild(n, visit, undefined)
  }
  return stmts.map(st => visit(st) as ts.Statement)
}

function splice_body(
  yielded: ts.Expression,
  loop_init: ts.ForInitializer,
  consumer_body: ts.Statement,
  gen_label: string,
  consumer_label: string | undefined,
  s: ast.State
): ts.Statement {
  const step_label = ast.fresh(s, 's')
  let used_step = false

  const label_map = new Map<string, string>()
  for (const l of ast.collect_labels(consumer_body)) {
    if (l !== consumer_label) label_map.set(l, ast.fresh(s, l))
  }
  const cloned = ast.rewrite_ast(consumer_body, s, { label_map, clone: true })

  const patch = (n: ts.Node, brk_d: number, cont_d: number, shadow: boolean): ts.Node => {
    if (ts.isFunctionLike(n)) return n
    if (ts.isLabeledStatement(n)) {
      return f.updateLabeledStatement(
        n,
        n.label,
        patch(n.statement, brk_d, cont_d, shadow || n.label.text === consumer_label) as ts.Statement
      )
    }
    if (
      ts.isForStatement(n) ||
      ts.isForInStatement(n) ||
      ts.isForOfStatement(n) ||
      ts.isWhileStatement(n) ||
      ts.isDoStatement(n)
    ) {
      return ts.visitEachChild(n, c => patch(c, brk_d + 1, cont_d + 1, shadow), undefined)
    }
    if (ts.isSwitchStatement(n)) {
      return ts.visitEachChild(n, c => patch(c, brk_d + 1, cont_d, shadow), undefined)
    }
    if (ts.isBreakStatement(n)) {
      const hit = (!n.label && brk_d === 0) || (Boolean(n.label) && !shadow && n.label!.text === consumer_label)
      return hit ? f.createBreakStatement(ast.id(gen_label)) : n
    }
    if (ts.isContinueStatement(n)) {
      const hit = (!n.label && cont_d === 0) || (Boolean(n.label) && !shadow && n.label!.text === consumer_label)
      if (!hit) return n
      used_step = true
      return f.createBreakStatement(ast.id(step_label))
    }
    return ts.visitEachChild(n, c => patch(c, brk_d, cont_d, shadow), undefined)
  }

  const body = patch(cloned, 0, 0, false) as ts.Statement
  const bound = new Set<string>()
  if (ts.isVariableDeclarationList(loop_init)) {
    for (const d of loop_init.declarations) ast.collect_binding_names(d.name, bound)
  }
  const refs = ast.collect_value_refs(yielded)
  const has_tdz = Array.from(bound).some(name => refs.has(name))

  const wrap = (val: ts.Expression): ts.Block => {
    const bind = ts.isVariableDeclarationList(loop_init)
      ? ast.var_stmt(
          loop_init.declarations[0].name,
          val,
          loop_init.flags & ts.NodeFlags.Const ? ts.NodeFlags.Const : ts.NodeFlags.Let
        )
      : f.createExpressionStatement(
          f.createBinaryExpression(loop_init, f.createToken(ts.SyntaxKind.EqualsToken), val)
        )
    return f.createBlock(ts.isBlock(body) ? [bind, ...body.statements] : [bind, body], true)
  }

  const block = has_tdz
    ? (() => {
        const tmp = ast.fresh(s, 'yield')
        return f.createBlock([ast.const_stmt(ast.id(tmp), yielded), wrap(ast.id(tmp))], true)
      })()
    : wrap(yielded)

  return used_step ? f.createLabeledStatement(ast.id(step_label), block) : block
}

// === Spread Lowering & Single-Use Local Generator Folding ===

function try_lower_spread(arr: ts.ArrayLiteralExpression, s: ast.State): ts.Expression | undefined {
  if (arr.elements.length !== 1 || !ts.isSpreadElement(arr.elements[0])) return undefined
  const src = arr.elements[0].expression
  if (!analyze.is_inlinable_iterable(s, src)) return undefined

  const out = ast.fresh(s, 'out')
  const item = ast.fresh(s, 'item')
  s.var_is_array.add(out)
  s.stats.spreads_lowered++

  const expr = ast.iife_expr([
    ast.const_stmt(ast.id(out), f.createArrayLiteralExpression([])),
    f.createForOfStatement(
      undefined,
      f.createVariableDeclarationList([f.createVariableDeclaration(ast.id(item))], ts.NodeFlags.Const),
      src,
      f.createExpressionStatement(
        f.createCallExpression(
          f.createPropertyAccessExpression(ast.id(out), ast.id('push')),
          undefined,
          [ast.id(item)]
        )
      )
    ),
    f.createReturnStatement(ast.id(out))
  ])
  s.node_is_array.add(expr)
  return expr
}

function fold_single_use_generators(stmts: readonly ts.Statement[], s: ast.State): ts.Statement[] {
  const out = Array.from(stmts)
  for (let i = 0; i < out.length; i++) {
    const st = out[i]
    if (s.disabled_nodes.has(st) || !ts.isVariableStatement(st)) continue
    if (!(st.declarationList.flags & ts.NodeFlags.Const) || st.declarationList.declarations.length !== 1) {
      continue
    }
    const d = st.declarationList.declarations[0]
    if (!ts.isIdentifier(d.name) || !d.initializer || !analyze.is_inlinable_iterable(s, d.initializer)) {
      continue
    }

    const name = d.name.text
    let uses = 0
    let target = -1
    for (let j = i + 1; j < out.length; j++) {
      const n = ast.collect_value_refs(out[j]).get(name) ?? 0
      if (n > 0) {
        uses += n
        if (target === -1) target = j
      }
    }
    if (uses !== 1 || target === -1 || s.disabled_nodes.has(out[target])) continue
    const tgt = out[target]
    if (
      !ts.isVariableStatement(tgt) &&
      !ts.isReturnStatement(tgt) &&
      !ts.isForOfStatement(tgt) &&
      !ts.isLabeledStatement(tgt)
    ) {
      continue
    }
    if (target > i + 1 && !args_side_effect_free(d.initializer)) continue
    if (!out.slice(i + 1, target).every(g => is_pure_var_stmt(g, s))) continue

    // Ensure `name` is not referenced inside a nested closure or loop body of `tgt`.
    if (used_inside_nested(tgt, name)) continue

    out[target] = ast.rewrite_ast(tgt, s, { expr_map: new Map([[name, d.initializer]]) })
    out.splice(i, 1)
    s.changed = true
    i--
  }
  return out
}

// === Parameter Binding ===

function bind_params(
  decl: ts.FunctionLikeDeclaration,
  args: readonly ts.Expression[],
  cross_module: boolean,
  s: ast.State
): { stmts: ts.Statement[]; var_map: Map<string, string>; iter_map: Map<string, ts.Expression> } {
  const assigned = decl.body ? ast.collect_assigned_names(decl.body) : new Set<string>()
  const var_map = new Map<string, string>()
  for (const name of ast.collect_declared_names(decl)) var_map.set(name, ast.fresh(s, name))

  const stmts: ts.Statement[] = []
  const iter_map = new Map<string, ts.Expression>()
  let has_rest = false

  for (let i = 0; i < decl.parameters.length; i++) {
    const p = decl.parameters[i]
    const renamed = ast.rewrite_ast(p.name, s, { var_map })
    const names = new Set<string>()
    ast.collect_binding_names(p.name, names)
    const is_mut = Array.from(names).some(n => assigned.has(n))
    const flags = is_mut ? ts.NodeFlags.Let : ts.NodeFlags.Const

    if (p.dotDotDotToken) {
      has_rest = true
      if (ts.isIdentifier(renamed) && !is_mut) s.var_is_array.add(renamed.text)
      stmts.push(ast.var_stmt(renamed, f.createArrayLiteralExpression(args.slice(i)), flags))
      break
    }

    const arg = args[i]
    if (
      arg &&
      !p.initializer &&
      !is_mut &&
      ts.isIdentifier(p.name) &&
      ts.isIdentifier(renamed) &&
      decl.body &&
      analyze.is_inlinable_iterable(s, arg) &&
      analyze.is_single_top_for_of_param(decl.body, p.name.text)
    ) {
      iter_map.set(renamed.text, hoist_iterable_args(arg, stmts, s))
      continue
    }

    let init: ts.Expression
    if (p.initializer) {
      const def = ast.rewrite_ast(p.initializer, s, { var_map, cross_module })
      if (!arg) init = def
      else {
        const val = ast.is_pure_expr(arg)
          ? arg
          : (() => {
              const tmp = ast.fresh(s, 'arg')
              stmts.push(ast.const_stmt(ast.id(tmp), arg))
              return ast.id(tmp)
            })()
        init = f.createConditionalExpression(
          f.createBinaryExpression(val, f.createToken(ts.SyntaxKind.EqualsEqualsEqualsToken), ast.id('undefined')),
          f.createToken(ts.SyntaxKind.QuestionToken),
          def,
          f.createToken(ts.SyntaxKind.ColonToken),
          val
        )
      }
    } else {
      init = arg ?? ast.id('undefined')
    }

    stmts.push(ast.var_stmt(renamed, init, flags))
    if (!is_mut && ts.isIdentifier(renamed)) {
      if (ast.is_array_expr(s, init)) s.var_is_array.add(renamed.text)
      const fn = ast.resolve_decl(s, init)
      if (fn) s.var_func.set(renamed.text, fn)
    }
  }

  if (!has_rest) {
    for (let i = decl.parameters.length; i < args.length; i++) {
      if (!ast.is_pure_expr(args[i])) stmts.push(f.createExpressionStatement(args[i]))
    }
  }
  return { stmts, var_map, iter_map }
}

function hoist_iterable_args(expr: ts.Expression, stmts: ts.Statement[], s: ast.State): ts.Expression {
  const one = (e: ts.Expression): ts.Expression => {
    if (analyze.is_inlinable_iterable(s, e)) return hoist_iterable_args(e, stmts, s)
    if (ast.is_pure_expr(e)) return e
    const tmp = ast.fresh(s, 'arg')
    if (ast.is_array_expr(s, e)) s.var_is_array.add(tmp)
    const fn = ast.resolve_decl(s, e)
    if (fn) s.var_func.set(tmp, fn)
    stmts.push(ast.const_stmt(ast.id(tmp), e))
    return ast.id(tmp)
  }
  const u = ast.unwrap(expr)
  if (ts.isArrayLiteralExpression(u)) return f.createArrayLiteralExpression(u.elements.map(one))
  if (ts.isCallExpression(u)) {
    const next = f.createCallExpression(u.expression, u.typeArguments, u.arguments.map(one))
    ast.copy_meta(u, next, s)
    return next
  }
  return expr
}

function replace_for_of_targets<T extends ts.Node>(
  root: T,
  map: ReadonlyMap<string, ts.Expression>,
  s: ast.State
): T {
  const visit = (n: ts.Node): ts.Node => {
    if (ts.isForOfStatement(n)) {
      const u = ast.unwrap(n.expression)
      if (ts.isIdentifier(u) && map.has(u.text)) {
        return f.updateForOfStatement(
          n,
          n.awaitModifier,
          n.initializer,
          map.get(u.text)!,
          visit(n.statement) as ts.Statement
        )
      }
    }
    const res = ts.visitEachChild(n, visit, undefined)
    ast.copy_meta(n, res, s)
    return res
  }
  return visit(root) as T
}

// === Small Helpers ===

function register_fresh_fn(st: ts.Statement, s: ast.State): void {
  if (!ts.isVariableStatement(st) || !(st.declarationList.flags & ts.NodeFlags.Const)) return
  if (st.declarationList.declarations.length !== 1) return
  const d = st.declarationList.declarations[0]
  if (!ts.isIdentifier(d.name) || !d.initializer || !fresh_re.test(d.name.text)) return
  const u = ast.unwrap(d.initializer)
  if (ts.isArrowFunction(u) || ts.isFunctionExpression(u)) s.var_func.set(d.name.text, u)
}

function fresh_labels(body: ts.Node, s: ast.State): Map<string, string> {
  const map = new Map<string, string>()
  for (const l of ast.collect_labels(body)) map.set(l, ast.fresh(s, l))
  return map
}

function args_side_effect_free(expr: ts.Expression): boolean {
  const u = ast.unwrap(expr)
  if (!ts.isCallExpression(u)) return ast.is_side_effect_free(u)
  return u.arguments.every(
    a => ast.is_side_effect_free(a) || (ts.isCallExpression(ast.unwrap(a)) && args_side_effect_free(a))
  )
}

function is_pure_var_stmt(st: ts.Statement, s: ast.State): boolean {
  if (!ts.isVariableStatement(st)) return false
  return st.declarationList.declarations.every(
    d =>
      !d.initializer ||
      ast.is_pure_expr(d.initializer) ||
      (analyze.is_inlinable_iterable(s, d.initializer) && args_side_effect_free(d.initializer))
  )
}

function used_inside_nested(stmt: ts.Statement, name: string): boolean {
  let found = false
  const walk = (n: ts.Node, nested: boolean): void => {
    if (found) return
    if (ts.isForOfStatement(n)) {
      walk(n.expression, nested)
      walk(n.statement, true)
      return
    }
    if (ts.isFunctionLike(n) || ts.isForStatement(n) || ts.isWhileStatement(n) || ts.isDoStatement(n)) {
      ts.forEachChild(n, c => walk(c, true))
      return
    }
    if (ts.isIdentifier(n) && n.text === name && nested) found = true
    else ts.forEachChild(n, c => walk(c, nested))
  }
  walk(stmt, false)
  return found
}
