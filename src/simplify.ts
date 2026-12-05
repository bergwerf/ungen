// Post-Inlining Local Simplifications
// ===================================

import ts from 'typescript'
import * as ast from './ast'

const f = ts.factory
const fresh_re = /^_[a-zA-Z0-9_]+_\d+$/

// === Main Simplification Pass ===

export function simplify_pass(
  sf: ts.SourceFile,
  s: ast.State,
  lower_arrays: boolean
): ts.SourceFile {
  const assigned = ast.collect_assigned_names(sf)

  function visit(node: ts.Node): ts.Node {
    if (s.disabled_nodes.has(node)) return node

    // Unwrap trivial single-return IIFE: `(() => { return E })()` -> `(E)`.
    if (ts.isCallExpression(node)) {
      const visited = ts.visitEachChild(node, visit, undefined) as ts.CallExpression
      ast.copy_meta(node, visited, s)
      const blk = unwrap_iife_block(visited)
      if (blk && blk.statements.length === 1) {
        const only = blk.statements[0]
        if (ts.isReturnStatement(only) && only.expression) {
          s.changed = true
          return is_atom(only.expression)
            ? only.expression
            : f.createParenthesizedExpression(only.expression)
        }
      }
      return visited
    }

    // `(params) => (() => { ... })()` -> `(params) => { ... }`
    if (ts.isArrowFunction(node) && !ts.isBlock(node.body)) {
      const blk = unwrap_iife_block(node.body)
      if (blk && !collides_with_params(blk, node.parameters)) {
        s.changed = true
        return f.updateArrowFunction(
          node,
          node.modifiers,
          node.typeParameters,
          node.parameters,
          node.type,
          node.equalsGreaterThanToken,
          visit(blk) as ts.Block
        )
      }
    }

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

    if (ts.isLabeledStatement(node)) {
      if (
        lower_arrays &&
        s.options.lower_array_for_of &&
        ts.isForOfStatement(node.statement) &&
        !s.disabled_nodes.has(node.statement)
      ) {
        const lowered = lower_array_loop(node.statement, node.label.text, assigned, s)
        if (lowered) {
          s.changed = true
          return visit(lowered)
        }
      }
      const inner = visit(node.statement) as ts.Statement
      if (!label_used(inner, node.label.text)) {
        s.changed = true
        return inner
      }
      return f.updateLabeledStatement(node, node.label, inner)
    }

    if (lower_arrays && s.options.lower_array_for_of && ts.isForOfStatement(node)) {
      const lowered = lower_array_loop(node, undefined, assigned, s)
      if (lowered) {
        s.changed = true
        return visit(lowered)
      }
    }

    if (ts.isIfStatement(node)) {
      const cond = visit(node.expression) as ts.Expression
      const b = static_bool(cond)
      if (b === true) {
        s.changed = true
        return visit(node.thenStatement)
      }
      if (b === false) {
        s.changed = true
        return node.elseStatement ? visit(node.elseStatement) : f.createEmptyStatement()
      }
      return f.updateIfStatement(
        node,
        cond,
        visit(node.thenStatement) as ts.Statement,
        node.elseStatement ? (visit(node.elseStatement) as ts.Statement) : undefined
      )
    }

    if (ts.isConditionalExpression(node)) {
      const cond = visit(node.condition) as ts.Expression
      const b = static_bool(cond)
      if (b !== undefined) {
        s.changed = true
        return visit(b ? node.whenTrue : node.whenFalse)
      }
      return f.updateConditionalExpression(
        node,
        cond,
        node.questionToken,
        visit(node.whenTrue) as ts.Expression,
        node.colonToken,
        visit(node.whenFalse) as ts.Expression
      )
    }

    if (ts.isBinaryExpression(node)) {
      const left = visit(node.left) as ts.Expression
      const right = visit(node.right) as ts.Expression
      const folded = fold_binary(left, node.operatorToken.kind, right)
      if (folded) {
        s.changed = true
        return folded
      }
      return f.updateBinaryExpression(node, left, node.operatorToken, right)
    }

    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
      const op = visit(node.operand) as ts.Expression
      const b = static_bool(op)
      if (b !== undefined) {
        s.changed = true
        return b ? f.createFalse() : f.createTrue()
      }
      return f.updatePrefixUnaryExpression(node, op)
    }

    if (ts.isParenthesizedExpression(node)) {
      const inner = visit(node.expression) as ts.Expression
      return is_atom(inner) ? inner : f.updateParenthesizedExpression(node, inner)
    }

    const updated = ts.visitEachChild(node, visit, undefined)
    ast.copy_meta(node, updated, s)
    return updated
  }

  function visit_stmts(stmts: readonly ts.Statement[]): ts.Statement[] {
    let list: ts.Statement[] = []
    for (const raw of stmts) {
      if (s.disabled_nodes.has(raw)) {
        list.push(raw)
        continue
      }
      const st = visit(raw) as ts.Statement
      if (ts.isEmptyStatement(st)) continue

      // `return (() => { ... })()` -> `{ ... }`
      if (ts.isReturnStatement(st) && st.expression) {
        const blk = unwrap_iife_block(st.expression)
        if (blk) {
          s.changed = true
          list.push(visit(blk) as ts.Statement)
          continue
        }
      }

      // `const x = (() => { ...; return E })()` -> `...; const x = E`
      const unrolled = unwrap_stmt_iife(st)
      if (unrolled) {
        s.changed = true
        for (const u of unrolled) list.push(visit(u) as ts.Statement)
        continue
      }

      const untupled = split_tuple_stmt(st, s)
      if (untupled) {
        s.changed = true
        list.push(...untupled)
      } else {
        list.push(st)
      }
    }

    list = flatten_safe_blocks(list, s)
    list = eliminate_tuple_temps(list, s)
    list = propagate_fresh_consts(list, assigned, s)
    return list
  }

  return f.updateSourceFile(sf, visit_stmts(sf.statements))
}

// === Tuple Destructuring Elimination ===

function split_tuple_stmt(stmt: ts.Statement, s: ast.State): ts.Statement[] | undefined {
  if (!ts.isVariableStatement(stmt) || stmt.declarationList.declarations.length !== 1) return undefined
  const d = stmt.declarationList.declarations[0]
  if (!ts.isArrayBindingPattern(d.name) || !d.initializer) return undefined

  const flags =
    stmt.declarationList.flags & ts.NodeFlags.Const ? ts.NodeFlags.Const : ts.NodeFlags.Let
  const init = ast.unwrap(d.initializer)

  // Extract simple identifier names from `[a, b, ...]`.
  const pat = d.name
  for (const el of pat.elements) {
    if (!ts.isOmittedExpression(el) && (el.dotDotDotToken || el.initializer || !ts.isIdentifier(el.name))) {
      return undefined
    }
  }

  if (ts.isArrayLiteralExpression(init)) {
    if (init.elements.some(ts.isSpreadElement)) return undefined
    const names: string[] = []
    const exprs: ts.Expression[] = []
    for (let i = 0; i < pat.elements.length; i++) {
      const el = pat.elements[i]
      const raw = init.elements[i]
      if (ts.isOmittedExpression(el)) {
        if (raw && !ts.isOmittedExpression(raw) && !ast.is_pure_expr(raw)) return undefined
        continue
      }
      names.push((el.name as ts.Identifier).text)
      exprs.push(raw && !ts.isOmittedExpression(raw) ? raw : ast.id('undefined'))
    }
    for (let i = pat.elements.length; i < init.elements.length; i++) {
      const extra = init.elements[i]
      if (!ts.isOmittedExpression(extra) && !ast.is_pure_expr(extra)) return undefined
    }
    if (has_self_shadow(names, exprs)) return undefined
    s.stats.tuples_eliminated++
    return names.map((n, i) => ast.var_stmt(ast.id(n), exprs[i], flags))
  }

  // `const [a, b] = cond ? [e1, e2] : [e3, e4]` (when branch elements are pure).
  if (ts.isConditionalExpression(init)) {
    const wt = ast.unwrap(init.whenTrue)
    const wf = ast.unwrap(init.whenFalse)
    const pure_arr = (e: ts.Expression): e is ts.ArrayLiteralExpression =>
      ts.isArrayLiteralExpression(e) &&
      e.elements.every(el => !ts.isSpreadElement(el) && !ts.isOmittedExpression(el) && ast.is_pure_expr(el))
    if (!pure_arr(wt) || !pure_arr(wf)) return undefined

    const names: string[] = []
    const t_ex: ts.Expression[] = []
    const f_ex: ts.Expression[] = []
    for (let i = 0; i < pat.elements.length; i++) {
      const el = pat.elements[i]
      if (ts.isOmittedExpression(el)) continue
      names.push((el.name as ts.Identifier).text)
      t_ex.push(wt.elements[i] ?? ast.id('undefined'))
      f_ex.push(wf.elements[i] ?? ast.id('undefined'))
    }
    if (has_self_shadow(names, t_ex) || has_self_shadow(names, f_ex)) return undefined
    const c = ast.fresh(s, 'c')
    s.stats.tuples_eliminated++
    return [
      ast.const_stmt(ast.id(c), init.condition),
      ...names.map((n, i) =>
        ast.var_stmt(
          ast.id(n),
          f.createConditionalExpression(
            ast.id(c),
            f.createToken(ts.SyntaxKind.QuestionToken),
            t_ex[i],
            f.createToken(ts.SyntaxKind.ColonToken),
            f_ex[i]
          ),
          flags
        )
      )
    ]
  }
  return undefined
}

function has_self_shadow(names: readonly string[], exprs: readonly ts.Expression[]): boolean {
  const prior = new Set<string>()
  for (let i = 0; i < names.length; i++) {
    const refs = ast.collect_value_refs(exprs[i])
    if (Array.from(prior).some(p => refs.has(p))) return true
    prior.add(names[i])
  }
  return false
}

function eliminate_tuple_temps(stmts: ts.Statement[], s: ast.State): ts.Statement[] {
  const out = stmts.slice()
  for (let i = 0; i + 1 < out.length; i++) {
    const [s1, s2] = [out[i], out[i + 1]]
    if (
      !ts.isVariableStatement(s1) ||
      !ts.isVariableStatement(s2) ||
      !(s1.declarationList.flags & ts.NodeFlags.Const) ||
      s1.declarationList.declarations.length !== 1 ||
      s2.declarationList.declarations.length !== 1
    ) {
      continue
    }
    const [d1, d2] = [s1.declarationList.declarations[0], s2.declarationList.declarations[0]]
    if (!ts.isIdentifier(d1.name) || !d1.initializer || !ts.isArrayBindingPattern(d2.name) || !d2.initializer) {
      continue
    }
    const tmp = d1.name.text
    const rhs = ast.unwrap(d2.initializer)
    if (!ts.isIdentifier(rhs) || rhs.text !== tmp) continue
    if (out.slice(i + 2).some(st => ast.collect_value_refs(st).has(tmp))) continue

    const split = split_tuple_stmt(ast.var_stmt(d2.name, d1.initializer, s2.declarationList.flags), s)
    if (split) {
      out.splice(i, 2, ...split)
      s.changed = true
      i--
    }
  }
  return out
}

// === Fresh Const Copy Propagation & Dead Code Cleanup ===

function propagate_fresh_consts(
  stmts: ts.Statement[],
  assigned: ReadonlySet<string>,
  s: ast.State
): ts.Statement[] {
  const out = stmts.slice()
  for (let i = 0; i < out.length; i++) {
    const st = out[i]
    if (s.disabled_nodes.has(st) || !ts.isVariableStatement(st)) continue
    if (!(st.declarationList.flags & ts.NodeFlags.Const) || st.declarationList.declarations.length !== 1) {
      continue
    }
    const d = st.declarationList.declarations[0]
    if (!ts.isIdentifier(d.name) || !d.initializer || !fresh_re.test(d.name.text)) continue
    const name = d.name.text
    const init = ast.unwrap(d.initializer)
    const tail = out.slice(i + 1)
    const uses = tail.reduce((n, t) => n + (ast.collect_value_refs(t).get(name) ?? 0), 0)

    if (uses === 0 && ast.is_pure_expr(init)) {
      out.splice(i, 1)
      s.changed = true
      i--
      continue
    }

    const pure_ret =
      tail.length > 0 &&
      ts.isReturnStatement(tail[tail.length - 1]) &&
      tail.slice(0, -1).every(t => ts.isVariableStatement(t) && Boolean(t.declarationList.flags & ts.NodeFlags.Const))

    const local_assigned = ast.collect_assigned_names(f.createBlock(tail))
    const init_refs = ast.collect_value_refs(init)
    const local_imm = Array.from(init_refs.keys()).every(
      k => !local_assigned.has(k) && !tail.some(t => ast.collect_declared_names(t).has(k))
    )

    const can_prop =
      is_simple_lit(init) ||
      (ts.isIdentifier(init) &&
        init.text !== name &&
        (!assigned.has(init.text) || pure_ret) &&
        !tail.some(t => ast.collect_declared_names(t).has(init.text))) ||
      (uses === 1 && pure_ret && ast.is_side_effect_free(init) && local_imm)

    if (can_prop) {
      const expr_map = new Map([[name, init]])
      for (let j = i + 1; j < out.length; j++) out[j] = ast.rewrite_ast(out[j], s, { expr_map })
      out.splice(i, 1)
      s.changed = true
      i--
    }
  }
  return out
}

// === Typed Array `for...of` Lowering ===

function lower_array_loop(
  stmt: ts.ForOfStatement,
  label: string | undefined,
  assigned: ReadonlySet<string>,
  s: ast.State
): ts.Statement | undefined {
  if (stmt.awaitModifier) return undefined
  const target = ast.unwrap(stmt.expression)
  if (!ast.is_array_expr(s, target)) return undefined

  const idx = ast.fresh(s, 'i')
  const needs_tmp = !ts.isIdentifier(target) || assigned.has(target.text)
  const arr = needs_tmp ? ast.fresh(s, 'arr') : target.text
  const elem = f.createElementAccessExpression(ast.id(arr), ast.id(idx))

  const bind = ts.isVariableDeclarationList(stmt.initializer)
    ? ast.var_stmt(
        stmt.initializer.declarations[0].name,
        elem,
        stmt.initializer.flags & ts.NodeFlags.Const ? ts.NodeFlags.Const : ts.NodeFlags.Let
      )
    : f.createExpressionStatement(
        f.createBinaryExpression(stmt.initializer, f.createToken(ts.SyntaxKind.EqualsToken), elem)
      )

  const loop = f.createForStatement(
    f.createVariableDeclarationList(
      [f.createVariableDeclaration(ast.id(idx), undefined, undefined, f.createNumericLiteral(0))],
      ts.NodeFlags.Let
    ),
    f.createBinaryExpression(
      ast.id(idx),
      f.createToken(ts.SyntaxKind.LessThanToken),
      f.createPropertyAccessExpression(ast.id(arr), ast.id('length'))
    ),
    f.createPostfixUnaryExpression(ast.id(idx), ts.SyntaxKind.PlusPlusToken),
    f.createBlock(ts.isBlock(stmt.statement) ? [bind, ...stmt.statement.statements] : [bind, stmt.statement], true)
  )

  const labeled = label ? f.createLabeledStatement(ast.id(label), loop) : loop
  s.stats.array_loops_lowered++
  return needs_tmp ? f.createBlock([ast.const_stmt(ast.id(arr), target), labeled], true) : labeled
}

// === Block Flattening, IIFE Unwrapping & Constant Folding ===

function flatten_safe_blocks(stmts: ts.Statement[], s: ast.State): ts.Statement[] {
  const outer = new Set<string>()
  for (const st of stmts) collect_top_decls(st, outer)

  const out: ts.Statement[] = []
  for (let i = 0; i < stmts.length; i++) {
    const st = stmts[i]
    if (!ts.isBlock(st) || s.disabled_nodes.has(st)) {
      out.push(st)
      continue
    }
    const inner = new Set<string>()
    for (const x of st.statements) collect_top_decls(x, inner)

    let conflict = Array.from(inner).some(n => outer.has(n))
    if (!conflict && inner.size > 0) {
      for (let j = 0; j < stmts.length && !conflict; j++) {
        if (j === i) continue
        const refs = ast.collect_value_refs(stmts[j])
        if (Array.from(inner).some(n => refs.has(n))) conflict = true
      }
    }
    if (conflict) {
      out.push(st)
      continue
    }
    for (const n of inner) outer.add(n)
    out.push(...st.statements)
    s.changed = true
  }
  return out
}

function unwrap_stmt_iife(st: ts.Statement): ts.Statement[] | undefined {
  const split = (expr: ts.Expression, make: (v: ts.Expression) => ts.Statement) => {
    const blk = unwrap_iife_block(expr)
    if (!blk || blk.statements.length === 0) return undefined
    const last = blk.statements[blk.statements.length - 1]
    if (!ts.isReturnStatement(last) || !last.expression) return undefined
    const prefix = blk.statements.slice(0, -1)
    if (prefix.some(has_return)) return undefined
    const decls = new Set<string>()
    for (const p of prefix) collect_top_decls(p, decls)
    if (Array.from(decls).some(n => !fresh_re.test(n))) return undefined
    return [...prefix, make(last.expression)]
  }

  if (ts.isVariableStatement(st) && st.declarationList.declarations.length === 1) {
    const d = st.declarationList.declarations[0]
    if (d.initializer) {
      const flags = st.declarationList.flags & ts.NodeFlags.Const ? ts.NodeFlags.Const : ts.NodeFlags.Let
      return split(d.initializer, v => ast.var_stmt(d.name, v, flags))
    }
  }
  if (
    ts.isExpressionStatement(st) &&
    ts.isBinaryExpression(st.expression) &&
    st.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    ts.isIdentifier(st.expression.left)
  ) {
    const lhs = st.expression.left
    return split(st.expression.right, v =>
      f.createExpressionStatement(
        f.createBinaryExpression(lhs, f.createToken(ts.SyntaxKind.EqualsToken), v)
      )
    )
  }
  return undefined
}

function collect_top_decls(st: ts.Statement, out: Set<string>): void {
  if (ts.isVariableStatement(st)) {
    for (const d of st.declarationList.declarations) ast.collect_binding_names(d.name, out)
  } else if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name) {
    out.add(st.name.text)
  }
}

function has_return(root: ts.Node): boolean {
  let found = false
  const walk = (n: ts.Node): void => {
    if (found || ts.isFunctionLike(n)) return
    if (ts.isReturnStatement(n)) found = true
    else ts.forEachChild(n, walk)
  }
  walk(root)
  return found
}

function label_used(root: ts.Node, label: string): boolean {
  let found = false
  const scan = (n: ts.Node): void => {
    if (found || ts.isFunctionLike(n)) return
    if ((ts.isBreakStatement(n) || ts.isContinueStatement(n)) && n.label?.text === label) found = true
    else ts.forEachChild(n, scan)
  }
  scan(root)
  return found
}

function static_bool(expr: ts.Expression): boolean | undefined {
  const u = ast.unwrap(expr)
  if (u.kind === ts.SyntaxKind.TrueKeyword) return true
  if (u.kind === ts.SyntaxKind.FalseKeyword) return false
  if (ts.isPrefixUnaryExpression(u) && u.operator === ts.SyntaxKind.ExclamationToken) {
    const b = static_bool(u.operand)
    return b === undefined ? undefined : !b
  }
  return undefined
}

function fold_binary(
  left: ts.Expression,
  op: ts.SyntaxKind,
  right: ts.Expression
): ts.Expression | undefined {
  const lb = static_bool(left)
  if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
    return lb === true ? right : lb === false ? f.createFalse() : undefined
  }
  if (op === ts.SyntaxKind.BarBarToken) {
    return lb === true ? f.createTrue() : lb === false ? right : undefined
  }
  if (op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsEqualsToken) {
    const eq = op === ts.SyntaxKind.EqualsEqualsEqualsToken
    const lu = is_undef(left)
    const ru = is_undef(right)
    if (lu && ru) return eq ? f.createTrue() : f.createFalse()
    if ((lu && is_defined_lit(right)) || (ru && is_defined_lit(left))) {
      return eq ? f.createFalse() : f.createTrue()
    }
  }
  return undefined
}

const is_undef = (e: ts.Expression): boolean => {
  const u = ast.unwrap(e)
  return ts.isIdentifier(u) && u.text === 'undefined'
}

const is_simple_lit = (e: ts.Expression): boolean =>
  ts.isNumericLiteral(e) ||
  ts.isStringLiteral(e) ||
  ts.isNoSubstitutionTemplateLiteral(e) ||
  e.kind === ts.SyntaxKind.TrueKeyword ||
  e.kind === ts.SyntaxKind.FalseKeyword ||
  e.kind === ts.SyntaxKind.NullKeyword ||
  (ts.isIdentifier(e) && e.text === 'undefined')

const is_atom = (e: ts.Expression): boolean => ts.isIdentifier(e) || is_simple_lit(e)

const is_defined_lit = (e: ts.Expression): boolean => {
  const u = ast.unwrap(e)
  return (
    is_simple_lit(u) ||
    ts.isArrowFunction(u) ||
    ts.isFunctionExpression(u) ||
    ts.isArrayLiteralExpression(u) ||
    ts.isObjectLiteralExpression(u)
  ) && !is_undef(u)
}

function unwrap_iife_block(expr: ts.Expression): ts.Block | undefined {
  const u = ast.unwrap(expr)
  if (!ts.isCallExpression(u) || u.arguments.length !== 0) return undefined
  const fn = ast.unwrap(u.expression)
  return ts.isArrowFunction(fn) && fn.parameters.length === 0 && ts.isBlock(fn.body)
    ? fn.body
    : undefined
}

function collides_with_params(block: ts.Block, params: readonly ts.ParameterDeclaration[]): boolean {
  const pnames = new Set<string>()
  for (const p of params) ast.collect_binding_names(p.name, pnames)
  const decls = new Set<string>()
  for (const st of block.statements) collect_top_decls(st, decls)
  return Array.from(decls).some(n => pnames.has(n))
}
