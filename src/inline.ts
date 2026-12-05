// Core Inlining Rewrites (Generators, Calls, Spreads, Local Bindings)
// ===================================================================
// Four orthogonal rewrites run to a fixed point:
//   1. Fold single-use `const g = iter` into its consumer (hoisting args first)
//   2. Inline `for (pat of G(...))` by splicing the consumer body at each `yield`
//   3. Inline wrappers, consumers, and callbacks uniformly as `(() => { ... })()`
//   4. Lower `[...G(...)]` to a `for...of` push loop inside an IIFE

import ts from 'typescript'
import * as analyze from './analyze'
import * as ast from './ts/ast'
import * as sym from './ts/symbol'

const f = ts.factory

// === Main Inlining Pass ===

export function inline_pass(sf: ts.SourceFile, s: sym.State): ts.SourceFile {
  const assigned = ast.collect_assigned_names(sf)
  const disabled = s.directives.disabled_nodes

  return ast.transform_blocks(
    sf,
    disabled,
    (node, visit) => {
      const loop = ast.match_for_of(node, disabled)
      if (loop) {
        const next = try_inline_for_of(loop.stmt, loop.label, s)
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
        sym.copy_meta(node, call, s)
        const inlined = try_inline_call(call, s)
        if (inlined) {
          s.changed = true
          return inlined
        }
        return call
      }
      return undefined
    },
    (stmts, visit) => {
      const list = fold_single_use_iterables(stmts, assigned, s)
      for (const st of list) register_fresh_fn(st, s)
      return list.map(st => (disabled.has(st) ? st : (visit(st) as ts.Statement)))
    },
    (from, to) => sym.copy_meta(from, to, s)
  )
}

// === 1. Single-Use Local Iterable Folding ===

function fold_single_use_iterables(
  stmts: readonly ts.Statement[],
  assigned: ReadonlySet<string>,
  s: sym.State
): ts.Statement[] {
  const out = Array.from(stmts)
  const disabled = s.directives.disabled_nodes

  for (let i = 0; i < out.length; i++) {
    const st = out[i]
    if (disabled.has(st) || !ts.isVariableStatement(st)) continue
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
    if (uses !== 1 || target === -1 || disabled.has(out[target])) continue
    const tgt = out[target]
    if (used_in_loop_or_fn(tgt, name) || !is_consuming_use(tgt, name)) continue

    // Hoist impure, mutable, or gap-shadowed sub-arguments right at `const name = ...`.
    const gap_decls = new Set<string>()
    for (let j = i + 1; j < target; j++) {
      for (const k of ast.collect_declared_names(out[j])) gap_decls.add(k)
    }
    const hoisted: ts.Statement[] = []
    const pure_iter = hoist_args(d.initializer, hoisted, assigned, gap_decls, s)

    out[target] = sym.rewrite(tgt, s, { expr_map: new Map([[name, pure_iter]]) })
    out.splice(i, 1, ...hoisted)
    s.changed = true
    i += hoisted.length - 1
  }
  return out
}

function hoist_args(
  expr: ts.Expression,
  out: ts.Statement[],
  assigned: ReadonlySet<string>,
  gap_decls: ReadonlySet<string>,
  s: sym.State
): ts.Expression {
  const one = (e: ts.Expression): ts.Expression => {
    if (analyze.is_inlinable_iterable(s, e)) return hoist_args(e, out, assigned, gap_decls, s)
    const e0 = ast.unwrap(e)
    const safe =
      (ts.isIdentifier(e0) && !assigned.has(e0.text) && !gap_decls.has(e0.text)) ||
      ((ts.isArrowFunction(e0) || ts.isFunctionExpression(e0)) &&
        !Array.from(ast.collect_value_refs(e0).keys()).some(k => gap_decls.has(k))) ||
      ts.isNumericLiteral(e0) ||
      ts.isStringLiteral(e0) ||
      e0.kind === ts.SyntaxKind.TrueKeyword ||
      e0.kind === ts.SyntaxKind.FalseKeyword ||
      e0.kind === ts.SyntaxKind.NullKeyword
    if (safe) return e

    const tmp = sym.fresh(s, 'arg')
    if (sym.is_array_expr(s, e)) s.var_is_array.add(tmp)
    const fn = sym.resolve_decl(s, e)
    if (fn) s.var_func.set(tmp, fn)
    out.push(ast.const_stmt(ast.id(tmp), e))
    return ast.id(tmp)
  }

  const e = ast.unwrap(expr)
  if (ts.isArrayLiteralExpression(e)) return f.createArrayLiteralExpression(e.elements.map(one))
  if (ts.isCallExpression(e)) {
    const next = f.createCallExpression(e.expression, e.typeArguments, e.arguments.map(one))
    sym.copy_meta(e, next, s)
    return next
  }
  return expr
}

// === 2. Generator & Literal Array `for...of` Inlining ===

function try_inline_for_of(
  stmt: ts.ForOfStatement,
  loop_label: string | undefined,
  s: sym.State
): ts.Statement | undefined {
  if (stmt.awaitModifier) return undefined
  const iter = ast.unwrap(stmt.expression)

  if (ts.isArrayLiteralExpression(iter)) {
    if (
      !analyze.is_inlinable_iterable(s, iter) ||
      !iter.elements.every(is_pure_iterable_tree) ||
      iter.elements.length * ast.count_nodes(stmt.statement) > s.options.max_duplication
    ) {
      return undefined
    }
    const g = sym.fresh(s, 'g')
    return f.createLabeledStatement(
      ast.id(g),
      f.createBlock(
        iter.elements.map(el => splice_body(el, stmt.initializer, stmt.statement, g, loop_label, s)),
        true
      )
    )
  }

  if (!ts.isCallExpression(iter) || iter.arguments.some(ts.isSpreadElement)) return undefined
  const decl = sym.resolve_decl(s, iter.expression)
  if (!decl) return undefined

  if (!decl.asteriskToken) {
    const wrapped = try_inline_call(iter, s)
    if (!wrapped) return undefined
    const next = f.updateForOfStatement(stmt, stmt.awaitModifier, stmt.initializer, wrapped, stmt.statement)
    return loop_label ? f.createLabeledStatement(ast.id(loop_label), next) : next
  }

  const chk = analyze.check_generator(s, decl, stmt.statement)
  if (!chk.ok) {
    s.stats.sites_skipped++
    return undefined
  }

  const { stmts: binds, var_map } = bind_params(decl, iter.arguments, Boolean(chk.cross_module), s)
  s.inline_stack.add(decl)
  s.active_depth++
  try {
    const g = sym.fresh(s, 'g')
    const cloned = sym.rewrite(decl.body as ts.Block, s, {
      var_map,
      label_map: fresh_labels(decl.body!, s),
      cross_module: chk.cross_module
    })
    const body = rewrite_yields(cloned.statements, stmt.initializer, stmt.statement, g, loop_label, s)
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
  s: sym.State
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
        const sub = sym.fresh(s, 'y')
        return f.createForOfStatement(
          undefined,
          f.createVariableDeclarationList([f.createVariableDeclaration(ast.id(sub))], ts.NodeFlags.Const),
          y.expression,
          splice_body(ast.id(sub), loop_init, consumer_body, gen_label, consumer_label, s)
        )
      }
      return splice_body(y.expression ?? ast.id('undefined'), loop_init, consumer_body, gen_label, consumer_label, s)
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
  s: sym.State
): ts.Statement {
  const step_label = sym.fresh(s, 's')
  let used_step = false

  const label_map = new Map<string, string>()
  for (const l of ast.collect_labels(consumer_body)) {
    if (l !== consumer_label) label_map.set(l, sym.fresh(s, l))
  }
  const cloned = sym.rewrite(consumer_body, s, { label_map, clone: true })

  // Map `break` -> `break gen_label` and `continue` -> `break step_label`
  // only when targeting this `for...of` (respecting nested loops and switches).
  const patch = (n: ts.Node, brk_d: number, cont_d: number, shadow: boolean): ts.Node => {
    if (ts.isFunctionLike(n)) return n
    if (ts.isLabeledStatement(n)) {
      return f.updateLabeledStatement(
        n,
        n.label,
        patch(n.statement, brk_d, cont_d, shadow || n.label.text === consumer_label) as ts.Statement
      )
    }
    if (ts.isForStatement(n) || ts.isForInStatement(n) || ts.isForOfStatement(n) || ts.isWhileStatement(n) || ts.isDoStatement(n)) {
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
  const has_tdz = Array.from(bound).some(name => ast.collect_value_refs(yielded).has(name))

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
        const tmp = sym.fresh(s, 'yield')
        return f.createBlock([ast.const_stmt(ast.id(tmp), yielded), wrap(ast.id(tmp))], true)
      })()
    : wrap(yielded)

  return used_step ? f.createLabeledStatement(ast.id(step_label), block) : block
}

// === 3. Unified Call Inlining (Wrappers, Consumers, Callbacks -> IIFE) ===

function try_inline_call(call: ts.CallExpression, s: sym.State): ts.Expression | undefined {
  if (call.arguments.some(ts.isSpreadElement)) return undefined

  const decl = sym.resolve_decl(s, call.expression)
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

  const e = ast.unwrap(call.expression)
  const cb =
    ts.isArrowFunction(e) || ts.isFunctionExpression(e)
      ? e
      : ts.isIdentifier(e)
        ? s.var_func.get(e.text)
        : undefined
  if (cb && !cb.asteriskToken && analyze.check_callback(s, cb).ok) {
    s.stats.callbacks_inlined++
    return inline_as_iife(cb, call.arguments, false, s)
  }
  return undefined
}

function inline_as_iife(
  decl: ts.FunctionLikeDeclaration,
  args: readonly ts.Expression[],
  cross_module: boolean,
  s: sym.State
): ts.Expression {
  const { stmts: binds, var_map } = bind_params(decl, args, cross_module, s)
  s.inline_stack.add(decl)
  s.active_depth++
  try {
    const body = sym.rewrite(decl.body!, s, {
      var_map,
      label_map: fresh_labels(decl.body!, s),
      cross_module
    })
    const stmts = ts.isBlock(body) ? body.statements : [f.createReturnStatement(body)]
    return ast.iife_expr([...binds, ...stmts])
  } finally {
    s.inline_stack.delete(decl)
    s.active_depth--
  }
}

// === 4. Array Spread Lowering (`[...G(...)]`) ===

function try_lower_spread(arr: ts.ArrayLiteralExpression, s: sym.State): ts.Expression | undefined {
  if (arr.elements.length !== 1 || !ts.isSpreadElement(arr.elements[0])) return undefined
  const src = arr.elements[0].expression
  if (!analyze.is_inlinable_iterable(s, src)) return undefined

  const out = sym.fresh(s, 'out')
  const item = sym.fresh(s, 'item')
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

// === Parameter Binding & Helpers ===

function bind_params(
  decl: ts.FunctionLikeDeclaration,
  args: readonly ts.Expression[],
  cross_module: boolean,
  s: sym.State
): { stmts: ts.Statement[]; var_map: Map<string, string> } {
  const assigned = decl.body ? ast.collect_assigned_names(decl.body) : new Set<string>()
  const var_map = new Map<string, string>()
  for (const name of ast.collect_declared_names(decl)) var_map.set(name, sym.fresh(s, name))

  const stmts: ts.Statement[] = []
  let has_rest = false

  for (let i = 0; i < decl.parameters.length; i++) {
    const p = decl.parameters[i]
    const renamed = sym.rewrite(p.name, s, { var_map })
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
    let init: ts.Expression
    if (p.initializer) {
      const def = sym.rewrite(p.initializer, s, { var_map, cross_module })
      if (!arg) init = def
      else {
        const val = ast.is_pure_expr(arg)
          ? arg
          : (() => {
              const tmp = sym.fresh(s, 'arg')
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
      if (sym.is_array_expr(s, init)) s.var_is_array.add(renamed.text)
      const fn = sym.resolve_decl(s, init)
      if (fn) s.var_func.set(renamed.text, fn)
    }
  }

  if (!has_rest) {
    for (let i = decl.parameters.length; i < args.length; i++) {
      if (!ast.is_pure_expr(args[i])) stmts.push(f.createExpressionStatement(args[i]))
    }
  }
  return { stmts, var_map }
}

function register_fresh_fn(st: ts.Statement, s: sym.State): void {
  if (!ts.isVariableStatement(st) || !(st.declarationList.flags & ts.NodeFlags.Const)) return
  if (st.declarationList.declarations.length !== 1) return
  const d = st.declarationList.declarations[0]
  if (!ts.isIdentifier(d.name) || !d.initializer || !ast.fresh_re.test(d.name.text)) return
  const e = ast.unwrap(d.initializer)
  if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) s.var_func.set(d.name.text, e)
}

function fresh_labels(body: ts.Node, s: sym.State): Map<string, string> {
  const map = new Map<string, string>()
  for (const l of ast.collect_labels(body)) map.set(l, sym.fresh(s, l))
  return map
}

function is_pure_iterable_tree(expr: ts.Expression): boolean {
  const e = ast.unwrap(expr)
  if (!ts.isCallExpression(e)) return ast.is_side_effect_free(e)
  return e.arguments.every(
    a => ast.is_side_effect_free(a) || (ts.isCallExpression(ast.unwrap(a)) && is_pure_iterable_tree(a))
  )
}

function used_in_loop_or_fn(stmt: ts.Statement, name: string): boolean {
  let found = false
  const walk = (n: ts.Node, nested: boolean): void => {
    if (found) return
    if (ts.isForOfStatement(n)) {
      walk(n.expression, nested)
      walk(n.statement, true)
      return
    }
    if (ts.isFunctionLike(n) || ts.isForStatement(n) || ts.isWhileStatement(n) || ts.isDoStatement(n)) {
      return ts.forEachChild(n, c => walk(c, true))
    }
    if (ts.isIdentifier(n) && n.text === name && nested) found = true
    else ts.forEachChild(n, c => walk(c, nested))
  }
  walk(stmt, false)
  return found
}

function is_consuming_use(stmt: ts.Statement, name: string): boolean {
  let ok = false
  const scan = (n: ts.Node): void => {
    if (ok) return
    if (ts.isForOfStatement(n) || ts.isSpreadElement(n)) {
      const e = ast.unwrap(n.expression)
      if (ts.isIdentifier(e) && e.text === name) ok = true
    } else if (ts.isCallExpression(n)) {
      if (n.arguments.some(a => {
        const e = ast.unwrap(a)
        return ts.isIdentifier(e) && e.text === name
      })) ok = true
    }
    if (!ok) ts.forEachChild(n, scan)
  }
  scan(stmt)
  return ok
}
