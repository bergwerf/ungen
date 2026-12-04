// Generator, Consumer, Wrapper, and Callback Inlining
// ===================================================

import ts from 'typescript'
import * as analyze from './analyze'
import * as scope from './scope'

const f = ts.factory

// === Main Inlining Pass ===

export function inline_pass(
  sf: ts.SourceFile,
  state: scope.Transform_State
): ts.SourceFile {
  function visit_node(node: ts.Node): ts.Node {
    if (state.disabled_nodes.has(node)) return node

    if (ts.isBlock(node)) {
      const stmts = process_statement_list(node.statements)
      return f.updateBlock(node, stmts)
    }
    if (ts.isCaseClause(node)) {
      const stmts = process_statement_list(node.statements)
      return f.updateCaseClause(
        node,
        visit_node(node.expression) as ts.Expression,
        stmts
      )
    }
    if (ts.isDefaultClause(node)) {
      const stmts = process_statement_list(node.statements)
      return f.updateDefaultClause(node, stmts)
    }

    // Labeled `for...of`: capture the label so `break L` / `continue L` work.
    if (
      ts.isLabeledStatement(node) &&
      ts.isForOfStatement(node.statement) &&
      !state.disabled_nodes.has(node.statement)
    ) {
      const inlined = try_inline_for_of(node.statement, node.label.text, state)
      if (inlined) {
        state.changed = true
        return visit_node(inlined)
      }
    }

    if (ts.isForOfStatement(node)) {
      const inlined = try_inline_for_of(node, undefined, state)
      if (inlined) {
        state.changed = true
        return visit_node(inlined)
      }
    }

    // Array spread `[...G(...)]` -> IIFE with `for...of`.
    if (ts.isArrayLiteralExpression(node)) {
      const lowered = try_lower_spread(node, state)
      if (lowered) {
        state.changed = true
        return visit_node(lowered)
      }
    }

    // Call expression: pass-through wrapper, consumer, or callback beta-reduction.
    if (ts.isCallExpression(node)) {
      const transformed_call = ts.visitEachChild(
        node,
        visit_node,
        undefined
      ) as ts.CallExpression
      // Preserve metadata from original call expression onto updated call.
      propagate_expr_meta(node, transformed_call, state)

      const wrapped = try_inline_wrapper(transformed_call, state)
      if (wrapped) {
        state.changed = true
        return wrapped
      }

      const consumed = try_inline_consumer(transformed_call, state)
      if (consumed) {
        state.changed = true
        return consumed
      }

      const reduced = try_beta_reduce_expr_call(transformed_call, state)
      if (reduced) {
        state.changed = true
        return reduced
      }

      return transformed_call
    }

    const updated = ts.visitEachChild(node, visit_node, undefined)
    if (ts.isExpression(node) && ts.isExpression(updated)) {
      propagate_expr_meta(node, updated, state)
    }
    return updated
  }

  function process_statement_list(
    stmts: readonly ts.Statement[]
  ): ts.Statement[] {
    let list = Array.from(stmts)
    if (state.options.inline_single_use_generators) {
      list = propagate_single_use_generators(list, state)
    }
    const out: ts.Statement[] = []
    for (const stmt of list) {
      if (state.disabled_nodes.has(stmt)) {
        out.push(stmt)
        continue
      }
      const expanded = try_beta_reduce_statement(stmt, state)
      if (expanded) {
        state.changed = true
        for (const s of expanded) {
          out.push(visit_node(s) as ts.Statement)
        }
        continue
      }
      out.push(visit_node(stmt) as ts.Statement)
    }
    return out
  }

  const stmts = process_statement_list(sf.statements)
  return f.updateSourceFile(sf, stmts)
}

// === Single-Use Local Generator Propagation ===

// Folds `const g = gen(...); ... consume(g)` when `g` is used once in the
// same block and all intervening statements are pure generator constructions.
function propagate_single_use_generators(
  stmts: ts.Statement[],
  state: scope.Transform_State
): ts.Statement[] {
  const result = stmts.slice()

  for (let i = 0; i < result.length; i++) {
    const stmt = result[i]
    if (state.disabled_nodes.has(stmt)) continue
    if (!ts.isVariableStatement(stmt)) continue
    const decl_list = stmt.declarationList
    if (!(decl_list.flags & ts.NodeFlags.Const)) continue
    if (decl_list.declarations.length !== 1) continue

    const decl = decl_list.declarations[0]
    if (!ts.isIdentifier(decl.name) || !decl.initializer) continue
    if (!analyze.is_inlinable_iterable_expr(state, decl.initializer)) continue

    const var_name = decl.name.text
    // Count uses across all remaining statements in this block.
    let total_uses = 0
    let target_idx = -1
    let inside_nested_or_branch = false

    for (let j = i + 1; j < result.length; j++) {
      const refs = new Map<string, number>()
      scope.collect_value_identifier_refs(result[j], refs)
      const count = refs.get(var_name) ?? 0
      if (count > 0) {
        total_uses += count
        if (target_idx === -1) target_idx = j
        if (used_inside_loop_or_fn(result[j], var_name)) {
          inside_nested_or_branch = true
        }
      }
    }

    if (total_uses !== 1 || target_idx === -1 || inside_nested_or_branch) {
      continue
    }
    if (state.disabled_nodes.has(result[target_idx])) continue

    // Verify all intervening statements are pure generator constructions
    // (or side-effect-free const bindings) so evaluation order is unchanged.
    let safe_gap = true
    for (let j = i + 1; j < target_idx; j++) {
      if (!is_pure_generator_decl_stmt(result[j], state)) {
        safe_gap = false
        break
      }
    }
    if (!safe_gap) continue

    // Check that the single use is directly in a generator-consuming position
    // (for...of, call argument, or array spread).
    if (!is_consumed_use(result[target_idx], var_name)) continue

    // Ensure initializer arguments are side-effect-free or target is immediately next.
    if (
      target_idx > i + 1 &&
      !call_args_side_effect_free(decl.initializer)
    ) {
      continue
    }

    const replaced = replace_identifier_once(
      result[target_idx],
      var_name,
      decl.initializer,
      state
    )
    if (replaced) {
      result[target_idx] = replaced
      result.splice(i, 1)
      state.changed = true
      i--
    }
  }

  return result
}

function is_pure_generator_decl_stmt(
  stmt: ts.Statement,
  state: scope.Transform_State
): boolean {
  if (!ts.isVariableStatement(stmt)) return false
  if (!(stmt.declarationList.flags & ts.NodeFlags.Const)) return false
  for (const d of stmt.declarationList.declarations) {
    if (!d.initializer) return false
    if (scope.is_pure_expression(d.initializer)) continue
    if (
      analyze.is_inlinable_iterable_expr(state, d.initializer) &&
      call_args_side_effect_free(d.initializer)
    ) {
      continue
    }
    return false
  }
  return true
}

function call_args_side_effect_free(expr: ts.Expression): boolean {
  const u = scope.unwrap_parens(expr)
  if (!ts.isCallExpression(u)) return scope.is_side_effect_free_arg(u)
  return u.arguments.every(
    a =>
      scope.is_side_effect_free_arg(a) ||
      (ts.isCallExpression(scope.unwrap_parens(a)) &&
        call_args_side_effect_free(a))
  )
}

function used_inside_loop_or_fn(node: ts.Node, name: string): boolean {
  let found = false
  function visit(n: ts.Node, guarded: boolean): void {
    if (found) return
    if (
      ts.isFunctionLike(n) ||
      ts.isForStatement(n) ||
      ts.isWhileStatement(n) ||
      ts.isDoStatement(n) ||
      ts.isIfStatement(n) ||
      ts.isConditionalExpression(n)
    ) {
      // Check header expressions of for/if at current guarded level, bodies guarded.
      if (ts.isIfStatement(n)) {
        visit(n.expression, guarded)
        visit(n.thenStatement, true)
        if (n.elseStatement) visit(n.elseStatement, true)
        return
      }
      if (ts.isFunctionLike(n)) {
        visit_children(n, true)
        return
      }
      visit_children(n, true)
      return
    }
    if (ts.isForOfStatement(n)) {
      visit(n.expression, guarded)
      visit(n.statement, true)
      return
    }
    if (ts.isIdentifier(n) && n.text === name && guarded) {
      found = true
      return
    }
    visit_children(n, guarded)
  }
  function visit_children(n: ts.Node, guarded: boolean): void {
    ts.forEachChild(n, c => visit(c, guarded))
  }
  visit(node, false)
  return found
}

function is_consumed_use(stmt: ts.Statement, name: string): boolean {
  let ok = false
  function visit(n: ts.Node): void {
    if (ok) return
    if (ts.isForOfStatement(n)) {
      const e = scope.unwrap_parens(n.expression)
      if (ts.isIdentifier(e) && e.text === name) {
        ok = true
        return
      }
    }
    if (ts.isCallExpression(n)) {
      for (const a of n.arguments) {
        const u = scope.unwrap_parens(a)
        if (ts.isIdentifier(u) && u.text === name) {
          ok = true
          return
        }
      }
    }
    if (ts.isSpreadElement(n)) {
      const u = scope.unwrap_parens(n.expression)
      if (ts.isIdentifier(u) && u.text === name) {
        ok = true
        return
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(stmt)
  return ok
}

function replace_identifier_once<T extends ts.Node>(
  node: T,
  name: string,
  replacement: ts.Expression,
  state: scope.Transform_State
): T | undefined {
  let done = false
  function visit(n: ts.Node): ts.Node {
    if (done) return n
    if (ts.isPropertyAccessExpression(n)) {
      const expr = visit(n.expression) as ts.Expression
      if (expr !== n.expression) {
        const res = f.updatePropertyAccessExpression(n, expr, n.name)
        propagate_expr_meta(n, res, state)
        return res
      }
      return n
    }
    if (ts.isIdentifier(n) && n.text === name) {
      done = true
      return replacement
    }
    const res = ts.visitEachChild(n, visit, undefined)
    if (ts.isExpression(n) && ts.isExpression(res)) {
      propagate_expr_meta(n, res, state)
    }
    return res
  }
  const out = visit(node) as T
  return done ? out : undefined
}

// === Array Spread Lowering ===

function try_lower_spread(
  arr: ts.ArrayLiteralExpression,
  state: scope.Transform_State
): ts.Expression | undefined {
  if (arr.elements.length !== 1) return undefined
  const only = arr.elements[0]
  if (!ts.isSpreadElement(only)) return undefined
  if (!analyze.is_inlinable_iterable_expr(state, only.expression)) {
    return undefined
  }

  const out_name = scope.fresh_name(state, 'out')
  const item_name = scope.fresh_name(state, 'item')
  state.var_is_array.add(out_name)

  const body = f.createBlock(
    [
      f.createVariableStatement(
        undefined,
        f.createVariableDeclarationList(
          [
            f.createVariableDeclaration(
              f.createIdentifier(out_name),
              undefined,
              undefined,
              f.createArrayLiteralExpression([])
            )
          ],
          ts.NodeFlags.Const
        )
      ),
      f.createForOfStatement(
        undefined,
        f.createVariableDeclarationList(
          [f.createVariableDeclaration(f.createIdentifier(item_name))],
          ts.NodeFlags.Const
        ),
        only.expression,
        f.createExpressionStatement(
          f.createCallExpression(
            f.createPropertyAccessExpression(
              f.createIdentifier(out_name),
              f.createIdentifier('push')
            ),
            undefined,
            [f.createIdentifier(item_name)]
          )
        )
      ),
      f.createReturnStatement(f.createIdentifier(out_name))
    ],
    true
  )

  state.stats.spreads_lowered++
  scope.record_event(state, {
    kind: 'inlined',
    category: 'spread',
    name: '[...]'
  })

  const iife = f.createCallExpression(
    f.createParenthesizedExpression(
      f.createArrowFunction(
        undefined,
        undefined,
        [],
        undefined,
        f.createToken(ts.SyntaxKind.EqualsGreaterThanToken),
        body
      )
    ),
    undefined,
    []
  )
  state.node_is_array.add(iife)
  return iife
}

// === Pass-Through Wrapper Inlining ===

function try_inline_wrapper(
  call: ts.CallExpression,
  state: scope.Transform_State
): ts.Expression | undefined {
  if (call.arguments.some(a => ts.isSpreadElement(a))) return undefined
  const decl = scope.get_resolved_decl(state, call.expression)
  if (!decl) return undefined

  const check = analyze.check_passthrough_wrapper(state, decl)
  if (!check.ok || !check.return_expr) return undefined

  // Check every parameter is an identifier and either used once in order or
  // receives a pure identifier/literal argument.
  const param_names: string[] = []
  for (const p of decl.parameters) {
    if (!ts.isIdentifier(p.name)) return undefined
    param_names.push(p.name.text)
  }

  const ref_counts = new Map<string, number>()
  scope.collect_value_identifier_refs(check.return_expr, ref_counts)

  for (let i = 0; i < param_names.length; i++) {
    const count = ref_counts.get(param_names[i]) ?? 0
    const arg = call.arguments[i]
    if (count === 0) {
      if (arg && !scope.is_pure_expression(arg)) return undefined
    } else if (count > 1) {
      if (
        !arg ||
        (!ts.isIdentifier(scope.unwrap_parens(arg)) &&
          !is_literal_expr(arg))
      ) {
        return undefined
      }
    }
  }

  // Verify parameter evaluation order if any argument has potential side effects.
  const has_impure_arg = call.arguments.some(a => !scope.is_pure_expression(a))
  if (has_impure_arg && !params_evaluated_in_order(check.return_expr, param_names)) {
    return undefined
  }

  // Clone return expression with cross-module resolution, then substitute params.
  const local_names = scope.collect_declared_names(decl)
  const var_map = new Map<string, string>()
  for (const name of local_names) {
    if (!param_names.includes(name)) {
      var_map.set(name, scope.fresh_name(state, name))
    }
  }
  const cloned = scope.clone_and_rename(
    check.return_expr,
    var_map,
    new Map(),
    state,
    Boolean(check.cross_module)
  )

  const param_expr_map = new Map<string, ts.Expression>()
  for (let i = 0; i < param_names.length; i++) {
    const arg = call.arguments[i] ?? f.createIdentifier('undefined')
    param_expr_map.set(param_names[i], arg)
  }

  const substituted = substitute_expr_map(cloned, param_expr_map, state)
  state.stats.wrappers_inlined++
  scope.record_event(state, {
    kind: 'inlined',
    category: 'wrapper',
    name: get_decl_name(decl, call.expression)
  })
  return substituted
}

// === Consumer Function Inlining ===

function try_inline_consumer(
  call: ts.CallExpression,
  state: scope.Transform_State
): ts.Expression | undefined {
  if (call.arguments.some(a => ts.isSpreadElement(a))) return undefined
  const decl = scope.get_resolved_decl(state, call.expression)
  if (!decl || !decl.body) return undefined

  const check = analyze.check_inlinable_consumer(state, decl, call.arguments)
  if (!check.ok) return undefined

  const { stmts: bind_stmts, var_map, inline_iter_map } = bind_parameters(
    decl,
    call.arguments,
    state,
    Boolean(check.cross_module)
  )

  state.inline_stack.add(decl)
  state.active_depth++
  try {
    const label_map = make_label_map(decl.body, state)
    let cloned_body = scope.clone_and_rename(
      decl.body,
      var_map,
      label_map,
      state,
      Boolean(check.cross_module)
    )
    if (inline_iter_map.size > 0) {
      cloned_body = substitute_for_of_targets(
        cloned_body,
        inline_iter_map,
        state
      )
    }

    const body_stmts: ts.Statement[] = [...bind_stmts]
    if (ts.isBlock(cloned_body)) {
      body_stmts.push(...cloned_body.statements)
    } else {
      body_stmts.push(f.createReturnStatement(cloned_body))
    }

    state.stats.consumers_inlined++
    scope.record_event(state, {
      kind: 'inlined',
      category: 'consumer',
      name: get_decl_name(decl, call.expression)
    })

    return f.createCallExpression(
      f.createParenthesizedExpression(
        f.createArrowFunction(
          undefined,
          undefined,
          [],
          undefined,
          f.createToken(ts.SyntaxKind.EqualsGreaterThanToken),
          f.createBlock(body_stmts, true)
        )
      ),
      undefined,
      []
    )
  } finally {
    state.inline_stack.delete(decl)
    state.active_depth--
  }
}

// === Generator & Literal Array `for...of` Inlining ===

function try_inline_for_of(
  stmt: ts.ForOfStatement,
  loop_label: string | undefined,
  state: scope.Transform_State
): ts.Statement | undefined {
  if (stmt.awaitModifier) return undefined
  const iter_expr = scope.unwrap_parens(stmt.expression)

  // Case 1: Array literal unrolling (`for (const x of [g1, g2])`).
  if (
    state.options.unroll_array_literals &&
    ts.isArrayLiteralExpression(iter_expr)
  ) {
    const unrolled = try_unroll_array_literal_for_of(
      stmt,
      iter_expr,
      loop_label,
      state
    )
    if (unrolled) return unrolled
  }

  // Case 2: Call to a generator (or pass-through wrapper returning a generator).
  if (!ts.isCallExpression(iter_expr)) return undefined
  if (iter_expr.arguments.some(a => ts.isSpreadElement(a))) return undefined

  const decl = scope.get_resolved_decl(state, iter_expr.expression)
  if (!decl) return undefined

  // Expand pass-through wrapper first if needed.
  if (!decl.asteriskToken) {
    const wrapped = try_inline_wrapper(iter_expr, state)
    if (wrapped) {
      const updated = f.updateForOfStatement(
        stmt,
        stmt.awaitModifier,
        stmt.initializer,
        wrapped,
        stmt.statement
      )
      return loop_label
        ? f.createLabeledStatement(f.createIdentifier(loop_label), updated)
        : updated
    }
    return undefined
  }

  const check = analyze.check_inlinable_generator(state, decl, stmt.statement)
  if (!check.ok) {
    state.stats.sites_skipped++
    scope.record_event(state, {
      kind: 'skipped',
      category: 'generator',
      name: get_decl_name(decl, iter_expr.expression),
      reason: check.reason
    })
    return undefined
  }

  const { stmts: bind_stmts, var_map, inline_iter_map } = bind_parameters(
    decl,
    iter_expr.arguments,
    state,
    Boolean(check.cross_module)
  )

  state.inline_stack.add(decl)
  state.active_depth++
  try {
    const gen_label = scope.fresh_name(state, 'g')
    const label_map = make_label_map(decl.body!, state)
    let cloned_body = scope.clone_and_rename(
      decl.body as ts.Block,
      var_map,
      label_map,
      state,
      Boolean(check.cross_module)
    )
    if (inline_iter_map.size > 0) {
      cloned_body = substitute_for_of_targets(
        cloned_body,
        inline_iter_map,
        state
      )
    }

    const rewritten_stmts = rewrite_generator_body(
      cloned_body.statements,
      stmt.initializer,
      stmt.statement,
      gen_label,
      loop_label,
      state
    )

    state.stats.generators_inlined++
    scope.record_event(state, {
      kind: 'inlined',
      category: 'generator',
      name: get_decl_name(decl, iter_expr.expression)
    })

    return f.createLabeledStatement(
      f.createIdentifier(gen_label),
      f.createBlock([...bind_stmts, ...rewritten_stmts], true)
    )
  } finally {
    state.inline_stack.delete(decl)
    state.active_depth--
  }
}

function try_unroll_array_literal_for_of(
  stmt: ts.ForOfStatement,
  arr: ts.ArrayLiteralExpression,
  loop_label: string | undefined,
  state: scope.Transform_State
): ts.Statement | undefined {
  if (arr.elements.length === 0 || arr.elements.length > 8) return undefined
  if (arr.elements.some(e => ts.isSpreadElement(e) || ts.isOmittedExpression(e))) {
    return undefined
  }
  // Only unroll when at least one element is an inlinable generator/iterable
  // (e.g. `it.concat([it.map(...), it.filter(...)])`), and all elements have
  // side-effect-free construction so early exit doesn't alter side effects.
  const has_gen = arr.elements.some(e =>
    analyze.is_inlinable_iterable_expr(state, e)
  )
  if (!has_gen) return undefined
  if (!arr.elements.every(e => call_args_side_effect_free(e))) return undefined

  const body_size = scope.count_ast_nodes(stmt.statement)
  if (arr.elements.length * body_size > state.options.max_duplication) {
    return undefined
  }

  const gen_label = scope.fresh_name(state, 'g')
  const stmts: ts.Statement[] = []
  for (const el of arr.elements) {
    stmts.push(
      splice_consumer_body(
        el,
        stmt.initializer,
        stmt.statement,
        gen_label,
        loop_label,
        state
      )
    )
  }
  return f.createLabeledStatement(
    f.createIdentifier(gen_label),
    f.createBlock(stmts, true)
  )
}

function rewrite_generator_body(
  stmts: readonly ts.Statement[],
  loop_init: ts.ForInitializer,
  consumer_body: ts.Statement,
  gen_label: string,
  consumer_label: string | undefined,
  state: scope.Transform_State
): ts.Statement[] {
  function visit(node: ts.Node): ts.Node {
    if (ts.isFunctionLike(node)) return node

    if (ts.isReturnStatement(node)) {
      const brk = f.createBreakStatement(f.createIdentifier(gen_label))
      if (node.expression && !scope.is_pure_expression(node.expression)) {
        return f.createBlock(
          [f.createExpressionStatement(node.expression), brk],
          true
        )
      }
      return brk
    }

    if (ts.isExpressionStatement(node) && ts.isYieldExpression(node.expression)) {
      const y = node.expression
      if (y.asteriskToken && y.expression) {
        const sub_var = scope.fresh_name(state, 'y')
        const sub_body = splice_consumer_body(
          f.createIdentifier(sub_var),
          loop_init,
          consumer_body,
          gen_label,
          consumer_label,
          state
        )
        return f.createForOfStatement(
          undefined,
          f.createVariableDeclarationList(
            [f.createVariableDeclaration(f.createIdentifier(sub_var))],
            ts.NodeFlags.Const
          ),
          y.expression,
          sub_body
        )
      }
      const yielded = y.expression ?? f.createIdentifier('undefined')
      return splice_consumer_body(
        yielded,
        loop_init,
        consumer_body,
        gen_label,
        consumer_label,
        state
      )
    }

    return ts.visitEachChild(node, visit, undefined)
  }

  return stmts.map(s => visit(s) as ts.Statement)
}

function splice_consumer_body(
  yielded_expr: ts.Expression,
  loop_init: ts.ForInitializer,
  consumer_body: ts.Statement,
  gen_label: string,
  consumer_label: string | undefined,
  state: scope.Transform_State
): ts.Statement {
  const step_label = scope.fresh_name(state, 's')
  let used_step_label = false

  // Clone consumer body with fresh local labels to avoid label collisions when
  // spliced at multiple yield sites.
  const inner_labels = scope.collect_declared_labels(consumer_body)
  const label_map = new Map<string, string>()
  for (const lbl of inner_labels) {
    if (lbl !== consumer_label) {
      label_map.set(lbl, scope.fresh_name(state, lbl))
    }
  }
  const cloned_body = scope.clone_and_rename(
    consumer_body,
    new Map(),
    label_map,
    state,
    false
  )

  function rewrite_jumps(
    node: ts.Node,
    break_depth: number,
    continue_depth: number,
    shadowed_consumer_label: boolean
  ): ts.Node {
    if (ts.isFunctionLike(node)) return node

    if (ts.isLabeledStatement(node)) {
      const shadows =
        shadowed_consumer_label ||
        (consumer_label !== undefined && node.label.text === consumer_label)
      return f.updateLabeledStatement(
        node,
        node.label,
        rewrite_jumps(
          node.statement,
          break_depth,
          continue_depth,
          shadows
        ) as ts.Statement
      )
    }

    if (
      ts.isForStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isDoStatement(node)
    ) {
      return ts.visitEachChild(
        node,
        child =>
          rewrite_jumps(
            child,
            break_depth + 1,
            continue_depth + 1,
            shadowed_consumer_label
          ),
        undefined
      )
    }

    if (ts.isSwitchStatement(node)) {
      return ts.visitEachChild(
        node,
        child =>
          rewrite_jumps(
            child,
            break_depth + 1,
            continue_depth,
            shadowed_consumer_label
          ),
        undefined
      )
    }

    if (ts.isBreakStatement(node)) {
      if (!node.label && break_depth === 0) {
        return f.createBreakStatement(f.createIdentifier(gen_label))
      }
      if (
        node.label &&
        !shadowed_consumer_label &&
        consumer_label !== undefined &&
        node.label.text === consumer_label
      ) {
        return f.createBreakStatement(f.createIdentifier(gen_label))
      }
      return node
    }

    if (ts.isContinueStatement(node)) {
      if (!node.label && continue_depth === 0) {
        used_step_label = true
        return f.createBreakStatement(f.createIdentifier(step_label))
      }
      if (
        node.label &&
        !shadowed_consumer_label &&
        consumer_label !== undefined &&
        node.label.text === consumer_label
      ) {
        used_step_label = true
        return f.createBreakStatement(f.createIdentifier(step_label))
      }
      return node
    }

    return ts.visitEachChild(
      node,
      child =>
        rewrite_jumps(
          child,
          break_depth,
          continue_depth,
          shadowed_consumer_label
        ),
      undefined
    )
  }

  const rewritten_body = rewrite_jumps(cloned_body, 0, 0, false) as ts.Statement
  const bound_names = new Set<string>()
  if (ts.isVariableDeclarationList(loop_init)) {
    for (const d of loop_init.declarations) {
      scope.collect_binding_names(d.name, bound_names)
    }
  }
  const yielded_refs = new Map<string, number>()
  scope.collect_value_identifier_refs(yielded_expr, yielded_refs)

  let has_tdz_shadow = false
  for (const name of bound_names) {
    if (yielded_refs.has(name)) {
      has_tdz_shadow = true
      break
    }
  }

  let block: ts.Block
  if (has_tdz_shadow) {
    // Evaluate `yielded_expr` outside the inner block so a loop variable with
    // the same name cannot shadow an outer reference inside `yielded_expr` (TDZ).
    const tmp = scope.fresh_name(state, 'yield')
    const eval_stmt = make_var_stmt(
      f.createIdentifier(tmp),
      yielded_expr,
      ts.NodeFlags.Const
    )
    const bind_stmt = make_loop_var_binding(loop_init, f.createIdentifier(tmp))
    const inner_stmts = ts.isBlock(rewritten_body)
      ? [bind_stmt, ...rewritten_body.statements]
      : [bind_stmt, rewritten_body]
    block = f.createBlock([eval_stmt, f.createBlock(inner_stmts, true)], true)
  } else {
    const bind_stmt = make_loop_var_binding(loop_init, yielded_expr)
    const body_stmts = ts.isBlock(rewritten_body)
      ? [bind_stmt, ...rewritten_body.statements]
      : [bind_stmt, rewritten_body]
    block = f.createBlock(body_stmts, true)
  }

  if (used_step_label) {
    return f.createLabeledStatement(f.createIdentifier(step_label), block)
  }
  return block
}

function make_loop_var_binding(
  loop_init: ts.ForInitializer,
  value_expr: ts.Expression
): ts.Statement {
  if (ts.isVariableDeclarationList(loop_init)) {
    const decl = loop_init.declarations[0]
    const flags =
      loop_init.flags & ts.NodeFlags.Const
        ? ts.NodeFlags.Const
        : ts.NodeFlags.Let
    return f.createVariableStatement(
      undefined,
      f.createVariableDeclarationList(
        [f.createVariableDeclaration(decl.name, undefined, undefined, value_expr)],
        flags
      )
    )
  }
  // Assignment target (`for (b of f(b, x))`).
  return f.createExpressionStatement(
    f.createBinaryExpression(
      loop_init,
      f.createToken(ts.SyntaxKind.EqualsToken),
      value_expr
    )
  )
}

// === Callback Beta-Reduction ===

// Statement-level callback inlining for:
//   - `const pat = _f(args)`
//   - `lhs = _f(args)`
//   - `if (_f(args)) { ... }`
//   - `return _f(args)`
function try_beta_reduce_statement(
  stmt: ts.Statement,
  state: scope.Transform_State
): ts.Statement[] | undefined {
  // Pattern 1: `const/let pat = cb(args)`
  if (
    ts.isVariableStatement(stmt) &&
    stmt.declarationList.declarations.length === 1
  ) {
    const decl = stmt.declarationList.declarations[0]
    if (decl.initializer && ts.isCallExpression(scope.unwrap_parens(decl.initializer))) {
      const call = scope.unwrap_parens(decl.initializer) as ts.CallExpression
      const lowered = lower_callback_call_to_stmts(
        call,
        state,
        expr =>
          f.createVariableStatement(
            undefined,
            f.createVariableDeclarationList(
              [f.createVariableDeclaration(decl.name, undefined, undefined, expr)],
              stmt.declarationList.flags & ts.NodeFlags.Const
                ? ts.NodeFlags.Const
                : ts.NodeFlags.Let
            )
          )
      )
      if (lowered) return lowered
    }
  }

  // Pattern 2: `lhs = cb(args)`
  if (
    ts.isExpressionStatement(stmt) &&
    ts.isBinaryExpression(stmt.expression) &&
    stmt.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    ts.isIdentifier(stmt.expression.left)
  ) {
    const lhs = stmt.expression.left
    const rhs = scope.unwrap_parens(stmt.expression.right)
    if (ts.isCallExpression(rhs)) {
      const lowered = lower_callback_call_to_stmts(
        rhs,
        state,
        expr =>
          f.createExpressionStatement(
            f.createBinaryExpression(
              lhs,
              f.createToken(ts.SyntaxKind.EqualsToken),
              expr
            )
          )
      )
      if (lowered) return lowered
    }
  }

  // Pattern 3: `if (cb(args)) thenStmt else elseStmt`
  if (ts.isIfStatement(stmt)) {
    const cond = scope.unwrap_parens(stmt.expression)
    if (ts.isCallExpression(cond)) {
      const lowered = lower_callback_call_to_stmts(
        cond,
        state,
        expr => f.updateIfStatement(stmt, expr, stmt.thenStatement, stmt.elseStatement)
      )
      if (lowered) return lowered
    }
  }

  return undefined
}

function lower_callback_call_to_stmts(
  call: ts.CallExpression,
  state: scope.Transform_State,
  wrap_result: (expr: ts.Expression) => ts.Statement
): ts.Statement[] | undefined {
  if (call.arguments.some(a => ts.isSpreadElement(a))) return undefined
  const fn = resolve_inlinable_callback(call, state)
  if (!fn) return undefined

  const check = analyze.check_inlinable_callback(state, fn)
  if (!check.ok || !fn.body) return undefined

  let ret_expr: ts.Expression | undefined
  if (ts.isBlock(fn.body)) {
    if (fn.body.statements.length !== 1) return undefined
    const only = fn.body.statements[0]
    if (!ts.isReturnStatement(only) || !only.expression) return undefined
    ret_expr = only.expression
  } else {
    ret_expr = fn.body
  }

  state.inline_stack.add(fn)
  state.active_depth++
  try {
    const { stmts: bind_stmts, var_map } = bind_parameters(
      fn,
      call.arguments,
      state,
      Boolean(check.cross_module)
    )
    const cloned_ret = scope.clone_and_rename(
      ret_expr,
      var_map,
      new Map(),
      state,
      Boolean(check.cross_module)
    )
    state.stats.callbacks_inlined++
    return [...bind_stmts, wrap_result(cloned_ret)]
  } finally {
    state.inline_stack.delete(fn)
    state.active_depth--
  }
}

// Safe expression-level beta reduction for single-expression callbacks
// (e.g. `p(a[i], a[j])` inside `for (...; j < n && p(a[i], a[j]); ...)`).
function try_beta_reduce_expr_call(
  call: ts.CallExpression,
  state: scope.Transform_State
): ts.Expression | undefined {
  if (call.arguments.some(a => ts.isSpreadElement(a))) return undefined
  const fn = resolve_inlinable_callback(call, state)
  if (!fn || !fn.body) return undefined

  const check = analyze.check_inlinable_callback(state, fn)
  if (!check.ok) return undefined

  let ret_expr: ts.Expression | undefined
  if (ts.isBlock(fn.body)) {
    if (fn.body.statements.length !== 1) return undefined
    const only = fn.body.statements[0]
    if (!ts.isReturnStatement(only) || !only.expression) return undefined
    ret_expr = only.expression
  } else {
    ret_expr = fn.body
  }

  if (fn.parameters.some(p => p.dotDotDotToken || p.initializer)) {
    return undefined
  }

  // Build direct parameter -> expression map (supporting simple identifier
  // params and tuple destructuring `([u, w]) => ...` when given `[e1, e2]`).
  const param_expr_map = new Map<string, ts.Expression>()
  const param_order: string[] = []

  for (let i = 0; i < fn.parameters.length; i++) {
    const param = fn.parameters[i]
    const arg = call.arguments[i] ?? f.createIdentifier('undefined')
    if (ts.isIdentifier(param.name)) {
      param_order.push(param.name.text)
      param_expr_map.set(param.name.text, arg)
    } else if (ts.isArrayBindingPattern(param.name)) {
      const u_arg = scope.unwrap_parens(arg)
      if (!ts.isArrayLiteralExpression(u_arg)) return undefined
      if (u_arg.elements.some(e => ts.isSpreadElement(e))) return undefined
      for (let j = 0; j < param.name.elements.length; j++) {
        const el = param.name.elements[j]
        if (ts.isOmittedExpression(el)) continue
        if (el.dotDotDotToken || el.initializer || !ts.isIdentifier(el.name)) {
          return undefined
        }
        const val = u_arg.elements[j] ?? f.createIdentifier('undefined')
        if (ts.isOmittedExpression(val)) {
          param_expr_map.set(el.name.text, f.createIdentifier('undefined'))
        } else {
          param_expr_map.set(el.name.text, val)
        }
        param_order.push(el.name.text)
      }
    } else {
      return undefined
    }
  }

  const ref_counts = new Map<string, number>()
  scope.collect_value_identifier_refs(ret_expr, ref_counts)

  let all_args_pure = true
  for (const [pname, arg] of param_expr_map) {
    const uses = ref_counts.get(pname) ?? 0
    if (!scope.is_side_effect_free_arg(arg)) {
      all_args_pure = false
    }
    if (uses === 0 && !scope.is_pure_expression(arg)) return undefined
    if (uses > 1 && !scope.is_pure_expression(arg)) return undefined
  }

  if (!all_args_pure && !params_evaluated_in_order(ret_expr, param_order)) {
    return undefined
  }

  // Avoid renaming local vars inside nested lambdas that match param names.
  const local_names = scope.collect_declared_names(fn)
  const var_map = new Map<string, string>()
  for (const name of local_names) {
    if (!param_expr_map.has(name)) {
      var_map.set(name, scope.fresh_name(state, name))
    }
  }

  const cloned = scope.clone_and_rename(
    ret_expr,
    var_map,
    new Map(),
    state,
    Boolean(check.cross_module)
  )
  state.stats.callbacks_inlined++
  return f.createParenthesizedExpression(
    substitute_expr_map(cloned, param_expr_map, state)
  )
}

function resolve_inlinable_callback(
  call: ts.CallExpression,
  state: scope.Transform_State
): ts.FunctionLikeDeclaration | undefined {
  const target = scope.unwrap_parens(call.expression)
  if (ts.isArrowFunction(target) || ts.isFunctionExpression(target)) {
    return target
  }
  if (ts.isIdentifier(target)) {
    const local_fn = state.var_func.get(target.text)
    if (local_fn && !local_fn.asteriskToken) return local_fn
  }
  return undefined
}

// === Parameter Binding ===

function bind_parameters(
  decl: ts.FunctionLikeDeclaration,
  args: readonly ts.Expression[],
  state: scope.Transform_State,
  cross_module: boolean
): {
  stmts: ts.Statement[]
  var_map: Map<string, string>
  inline_iter_map: Map<string, ts.Expression>
} {
  const local_names = scope.collect_declared_names(decl)
  const assigned_names = decl.body
    ? scope.collect_assigned_names(decl.body)
    : new Set<string>()

  const var_map = new Map<string, string>()
  for (const name of local_names) {
    var_map.set(name, scope.fresh_name(state, name))
  }

  const stmts: ts.Statement[] = []
  const inline_iter_map = new Map<string, ts.Expression>()

  const bound_arg_exprs: ts.Expression[] = Array.from(args)
  const param_count = decl.parameters.length
  let rest_index = -1

  for (let i = 0; i < param_count; i++) {
    const param = decl.parameters[i]
    if (param.dotDotDotToken) {
      rest_index = i
      const rest_items = bound_arg_exprs.slice(i)
      const rest_arr = f.createArrayLiteralExpression(rest_items)
      const renamed_name = rename_binding_name(param.name, var_map, state)
      const is_mut = binding_is_assigned(param.name, assigned_names)
      if (ts.isIdentifier(renamed_name) && !is_mut) {
        state.var_is_array.add(renamed_name.text)
      }
      stmts.push(
        make_var_stmt(
          renamed_name,
          rest_arr,
          is_mut ? ts.NodeFlags.Let : ts.NodeFlags.Const
        )
      )
      break
    }

    const raw_arg = bound_arg_exprs[i]
    const renamed_name = rename_binding_name(param.name, var_map, state)
    const is_mut = binding_is_assigned(param.name, assigned_names)
    const decl_flags = is_mut ? ts.NodeFlags.Let : ts.NodeFlags.Const

    // If this parameter receives an inlinable iterable (generator call or
    // literal array of generators) and is consumed exactly once by a top-level
    // `for...of`, hoist any impure sub-arguments now and substitute directly
    // into `for...of` so nested generators fuse across `if`/`let` statements.
    if (
      raw_arg &&
      !param.initializer &&
      !is_mut &&
      ts.isIdentifier(param.name) &&
      ts.isIdentifier(renamed_name) &&
      decl.body &&
      analyze.is_inlinable_iterable_expr(state, raw_arg) &&
      analyze.is_single_top_level_for_of_param(decl.body, param.name.text)
    ) {
      const pure_iter = hoist_iterable_args(raw_arg, stmts, state)
      inline_iter_map.set(renamed_name.text, pure_iter)
      continue
    }

    if (param.initializer) {
      const cloned_default = scope.clone_and_rename(
        param.initializer,
        var_map,
        new Map(),
        state,
        cross_module
      )
      if (!raw_arg) {
        stmts.push(make_var_stmt(renamed_name, cloned_default, decl_flags))
        track_bound_var_meta(renamed_name, cloned_default, is_mut, state)
      } else if (scope.is_pure_expression(raw_arg)) {
        const init = f.createConditionalExpression(
          f.createBinaryExpression(
            raw_arg,
            f.createToken(ts.SyntaxKind.EqualsEqualsEqualsToken),
            f.createIdentifier('undefined')
          ),
          f.createToken(ts.SyntaxKind.QuestionToken),
          cloned_default,
          f.createToken(ts.SyntaxKind.ColonToken),
          raw_arg
        )
        stmts.push(make_var_stmt(renamed_name, init, decl_flags))
      } else {
        const tmp = scope.fresh_name(state, 'arg')
        stmts.push(
          make_var_stmt(f.createIdentifier(tmp), raw_arg, ts.NodeFlags.Const)
        )
        const init = f.createConditionalExpression(
          f.createBinaryExpression(
            f.createIdentifier(tmp),
            f.createToken(ts.SyntaxKind.EqualsEqualsEqualsToken),
            f.createIdentifier('undefined')
          ),
          f.createToken(ts.SyntaxKind.QuestionToken),
          cloned_default,
          f.createToken(ts.SyntaxKind.ColonToken),
          f.createIdentifier(tmp)
        )
        stmts.push(make_var_stmt(renamed_name, init, decl_flags))
      }
    } else {
      const init = raw_arg ?? f.createIdentifier('undefined')
      stmts.push(make_var_stmt(renamed_name, init, decl_flags))
      track_bound_var_meta(renamed_name, init, is_mut, state)
    }
  }

  // Evaluate any extra arguments beyond formal parameters for side effects.
  if (rest_index === -1 && bound_arg_exprs.length > param_count) {
    for (let i = param_count; i < bound_arg_exprs.length; i++) {
      if (!scope.is_pure_expression(bound_arg_exprs[i])) {
        stmts.push(f.createExpressionStatement(bound_arg_exprs[i]))
      }
    }
  }

  return { stmts, var_map, inline_iter_map }
}

// Hoists any non-pure argument expressions of a generator call or array of
// generator calls so evaluation order is preserved at call entry.
function hoist_iterable_args(
  expr: ts.Expression,
  stmts: ts.Statement[],
  state: scope.Transform_State
): ts.Expression {
  const u = scope.unwrap_parens(expr)
  if (ts.isArrayLiteralExpression(u)) {
    const els = u.elements.map(el =>
      analyze.is_inlinable_iterable_expr(state, el)
        ? hoist_iterable_args(el, stmts, state)
        : hoist_value_arg(el, stmts, state)
    )
    return f.createArrayLiteralExpression(els)
  }
  if (ts.isCallExpression(u)) {
    const new_args = u.arguments.map(a =>
      analyze.is_inlinable_iterable_expr(state, a)
        ? hoist_iterable_args(a, stmts, state)
        : hoist_value_arg(a, stmts, state)
    )
    const call = f.createCallExpression(u.expression, u.typeArguments, new_args)
    propagate_expr_meta(u, call, state)
    return call
  }
  return expr
}

function hoist_value_arg(
  arg: ts.Expression,
  stmts: ts.Statement[],
  state: scope.Transform_State
): ts.Expression {
  if (scope.is_pure_expression(arg)) return arg
  const tmp = scope.fresh_name(state, 'arg')
  const id = f.createIdentifier(tmp)
  if (scope.is_known_array_expr(state, arg)) state.var_is_array.add(tmp)
  const fn = scope.get_resolved_decl(state, arg)
  if (fn) state.var_func.set(tmp, fn)
  stmts.push(make_var_stmt(id, arg, ts.NodeFlags.Const))
  return id
}

function substitute_for_of_targets<T extends ts.Node>(
  root: T,
  map: ReadonlyMap<string, ts.Expression>,
  state: scope.Transform_State
): T {
  function visit(n: ts.Node): ts.Node {
    if (ts.isForOfStatement(n)) {
      const target = scope.unwrap_parens(n.expression)
      if (ts.isIdentifier(target) && map.has(target.text)) {
        return f.updateForOfStatement(
          n,
          n.awaitModifier,
          n.initializer,
          map.get(target.text)!,
          visit(n.statement) as ts.Statement
        )
      }
    }
    const res = ts.visitEachChild(n, visit, undefined)
    if (ts.isExpression(n) && ts.isExpression(res)) {
      propagate_expr_meta(n, res, state)
    }
    return res
  }
  return visit(root) as T
}

function track_bound_var_meta(
  name: ts.BindingName,
  init: ts.Expression,
  is_mut: boolean,
  state: scope.Transform_State
): void {
  if (is_mut || !ts.isIdentifier(name)) return
  if (scope.is_known_array_expr(state, init)) {
    state.var_is_array.add(name.text)
  }
  const fn = scope.get_resolved_decl(state, init)
  if (fn) {
    state.var_func.set(name.text, fn)
  }
}

function rename_binding_name(
  bn: ts.BindingName,
  var_map: ReadonlyMap<string, string>,
  state: scope.Transform_State
): ts.BindingName {
  return scope.clone_and_rename(bn, var_map, new Map(), state, false)
}

function binding_is_assigned(
  bn: ts.BindingName,
  assigned: ReadonlySet<string>
): boolean {
  const names = new Set<string>()
  scope.collect_binding_names(bn, names)
  for (const n of names) {
    if (assigned.has(n)) return true
  }
  return false
}

function make_var_stmt(
  name: ts.BindingName,
  init: ts.Expression,
  flags: ts.NodeFlags
): ts.VariableStatement {
  return f.createVariableStatement(
    undefined,
    f.createVariableDeclarationList(
      [f.createVariableDeclaration(name, undefined, undefined, init)],
      flags
    )
  )
}

// === Helpers ===

function make_label_map(
  body: ts.Node,
  state: scope.Transform_State
): Map<string, string> {
  const labels = scope.collect_declared_labels(body)
  const map = new Map<string, string>()
  for (const lbl of labels) {
    map.set(lbl, scope.fresh_name(state, lbl))
  }
  return map
}

function get_decl_name(
  decl: ts.FunctionLikeDeclaration,
  callee: ts.Expression
): string {
  if (decl.name && ts.isIdentifier(decl.name)) return decl.name.text
  if (ts.isIdentifier(callee)) return callee.text
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text
  return '<anonymous>'
}

function propagate_expr_meta(
  from: ts.Expression,
  to: ts.Expression,
  state: scope.Transform_State
): void {
  if (from === to) return
  const decl = state.node_decl.get(from)
  if (decl) state.node_decl.set(to, decl)
  if (state.node_is_array.has(from)) state.node_is_array.add(to)
}

function is_literal_expr(expr: ts.Expression): boolean {
  const u = scope.unwrap_parens(expr)
  return (
    ts.isNumericLiteral(u) ||
    ts.isStringLiteral(u) ||
    ts.isNoSubstitutionTemplateLiteral(u) ||
    u.kind === ts.SyntaxKind.TrueKeyword ||
    u.kind === ts.SyntaxKind.FalseKeyword ||
    u.kind === ts.SyntaxKind.NullKeyword
  )
}

function params_evaluated_in_order(
  expr: ts.Expression,
  params: readonly string[]
): boolean {
  const seen: string[] = []
  let unsafe = false
  const param_set = new Set(params)

  function visit(n: ts.Node, conditional: boolean): void {
    if (unsafe) return
    if (ts.isFunctionLike(n)) {
      // Capturing an impure param expression inside a closure defers evaluation.
      const refs = new Map<string, number>()
      scope.collect_value_identifier_refs(n, refs)
      for (const p of params) {
        if (refs.has(p)) unsafe = true
      }
      return
    }
    if (ts.isConditionalExpression(n)) {
      visit(n.condition, conditional)
      visit(n.whenTrue, true)
      visit(n.whenFalse, true)
      return
    }
    if (
      ts.isBinaryExpression(n) &&
      (n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        n.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
    ) {
      visit(n.left, conditional)
      visit(n.right, true)
      return
    }
    if (ts.isPropertyAccessExpression(n)) {
      visit(n.expression, conditional)
      return
    }
    if (ts.isIdentifier(n) && param_set.has(n.text)) {
      if (conditional) {
        unsafe = true
        return
      }
      seen.push(n.text)
      return
    }
    ts.forEachChild(n, c => visit(c, conditional))
  }

  visit(expr, false)
  if (unsafe) return false

  let last_idx = -1
  for (const name of seen) {
    const idx = params.indexOf(name)
    if (idx < last_idx) return false
    last_idx = idx
  }
  return true
}

function substitute_expr_map(
  expr: ts.Expression,
  map: ReadonlyMap<string, ts.Expression>,
  state: scope.Transform_State
): ts.Expression {
  function visit(n: ts.Node): ts.Node {
    if (ts.isPropertyAccessExpression(n)) {
      const updated_obj = visit(n.expression) as ts.Expression
      const res = n.questionDotToken
        ? f.createPropertyAccessChain(updated_obj, n.questionDotToken, n.name)
        : f.createPropertyAccessExpression(updated_obj, n.name)
      propagate_expr_meta(n, res, state)
      return res
    }
    if (ts.isPropertyAssignment(n)) {
      const name = ts.isComputedPropertyName(n.name)
        ? f.createComputedPropertyName(
            visit(n.name.expression) as ts.Expression
          )
        : n.name
      return f.createPropertyAssignment(
        name,
        visit(n.initializer) as ts.Expression
      )
    }
    if (ts.isShorthandPropertyAssignment(n)) {
      const sub = map.get(n.name.text)
      if (sub) {
        return f.createPropertyAssignment(n.name, sub)
      }
      return n
    }
    if (ts.isIdentifier(n)) {
      const sub = map.get(n.text)
      if (sub) return sub
      return n
    }
    const res = ts.visitEachChild(n, visit, undefined)
    if (ts.isExpression(n) && ts.isExpression(res)) {
      propagate_expr_meta(n, res, state)
    }
    return res
  }
  return visit(expr) as ts.Expression
}
