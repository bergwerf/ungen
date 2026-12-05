// TypeScript AST Builders, Queries, Tree Traversal, and Rewriting
// ===============================================================

import ts from 'typescript'

const f = ts.factory

// === Constants & Builders ===

export const fresh_re = /^_[a-zA-Z0-9_]+_\d+$/

export const id = (name: string) => f.createIdentifier(name)

export const var_stmt = (
  name: ts.BindingName,
  init: ts.Expression | undefined,
  flags: ts.NodeFlags
) =>
  f.createVariableStatement(
    undefined,
    f.createVariableDeclarationList(
      [f.createVariableDeclaration(name, undefined, undefined, init)],
      flags
    )
  )

export const const_stmt = (name: ts.BindingName, init: ts.Expression) =>
  var_stmt(name, init, ts.NodeFlags.Const)

export const iife_expr = (stmts: readonly ts.Statement[]) =>
  f.createCallExpression(
    f.createParenthesizedExpression(
      f.createArrowFunction(
        undefined,
        undefined,
        [],
        undefined,
        f.createToken(ts.SyntaxKind.EqualsGreaterThanToken),
        f.createBlock(stmts, true)
      )
    ),
    undefined,
    []
  )

export const is_assign_op = (k: ts.SyntaxKind): boolean =>
  k >= ts.SyntaxKind.FirstAssignment && k <= ts.SyntaxKind.LastAssignment

export const is_original = (n: ts.Node): boolean =>
  n.pos >= 0 && n.end >= 0 && (ts.isSourceFile(n) || Boolean(n.parent))

export function unwrap(e: ts.Expression): ts.Expression {
  while (
    ts.isParenthesizedExpression(e) ||
    ts.isAsExpression(e) ||
    ts.isNonNullExpression(e) ||
    ts.isSatisfiesExpression(e)
  ) {
    e = e.expression
  }
  return e
}

export function unwrap_iife_block(expr: ts.Expression): ts.Block | undefined {
  const e = unwrap(expr)
  if (!ts.isCallExpression(e) || e.arguments.length !== 0) return undefined
  const fn = unwrap(e.expression)
  return ts.isArrowFunction(fn) && fn.parameters.length === 0 && ts.isBlock(fn.body)
    ? fn.body
    : undefined
}

export function match_for_of(
  node: ts.Node,
  disabled: WeakSet<ts.Node>
): { stmt: ts.ForOfStatement; label?: string } | undefined {
  if (ts.isForOfStatement(node)) return { stmt: node }
  if (
    ts.isLabeledStatement(node) &&
    ts.isForOfStatement(node.statement) &&
    !disabled.has(node.statement)
  ) {
    return { stmt: node.statement, label: node.label.text }
  }
  return undefined
}

// Generic statement-list-aware pass runner used by both inline and simplify.
export function transform_blocks(
  sf: ts.SourceFile,
  disabled: WeakSet<ts.Node>,
  on_node: (node: ts.Node, visit: (n: ts.Node) => ts.Node) => ts.Node | undefined,
  on_stmts: (
    stmts: readonly ts.Statement[],
    visit: (n: ts.Node) => ts.Node
  ) => ts.Statement[],
  on_copy?: (from: ts.Node, to: ts.Node) => void
): ts.SourceFile {
  function visit(node: ts.Node): ts.Node {
    if (disabled.has(node)) return node
    if (ts.isBlock(node)) return f.updateBlock(node, on_stmts(node.statements, visit))
    if (ts.isCaseClause(node)) {
      return f.updateCaseClause(
        node,
        visit(node.expression) as ts.Expression,
        on_stmts(node.statements, visit)
      )
    }
    if (ts.isDefaultClause(node)) {
      return f.updateDefaultClause(node, on_stmts(node.statements, visit))
    }
    const custom = on_node(node, visit)
    if (custom !== undefined) return custom
    const next = ts.visitEachChild(node, visit, undefined)
    on_copy?.(node, next)
    return next
  }
  return f.updateSourceFile(sf, on_stmts(sf.statements, visit))
}

// === Cloning, Alpha-Renaming, and Substitution ===

export interface Rewrite_Hooks {
  readonly var_map?: ReadonlyMap<string, string>
  readonly label_map?: ReadonlyMap<string, string>
  readonly expr_map?: ReadonlyMap<string, ts.Expression>
  readonly clone?: boolean
  readonly map_external?: (n: ts.Node) => ts.Expression | undefined
  readonly keep_meta?: (orig: ts.Node, next: ts.Node) => void
}

export function rewrite_node<T extends ts.Node>(node: T, h: Rewrite_Hooks): T {
  const { var_map, label_map, expr_map, map_external, keep_meta } = h
  const clone = h.clone ?? Boolean(var_map || label_map || map_external)

  const keep = (orig: ts.Node, next: ts.Node): ts.Node => {
    keep_meta?.(orig, next)
    return next
  }

  const map_bn = (bn: ts.BindingName): ts.BindingName => {
    if (ts.isIdentifier(bn)) return id(var_map?.get(bn.text) ?? bn.text)
    if (ts.isArrayBindingPattern(bn)) {
      return f.createArrayBindingPattern(
        bn.elements.map(e =>
          ts.isOmittedExpression(e)
            ? f.createOmittedExpression()
            : f.createBindingElement(
                e.dotDotDotToken,
                undefined,
                map_bn(e.name),
                e.initializer ? (visit(e.initializer) as ts.Expression) : undefined
              )
        )
      )
    }
    return f.createObjectBindingPattern(
      bn.elements.map(e => {
        let prop = e.propertyName
        if (!prop && ts.isIdentifier(e.name) && var_map?.has(e.name.text)) prop = id(e.name.text)
        else if (prop && ts.isComputedPropertyName(prop)) {
          prop = f.createComputedPropertyName(visit(prop.expression) as ts.Expression)
        }
        return f.createBindingElement(
          e.dotDotDotToken,
          prop,
          map_bn(e.name),
          e.initializer ? (visit(e.initializer) as ts.Expression) : undefined
        )
      })
    )
  }

  function visit(n: ts.Node): ts.Node {
    if (
      clone &&
      (ts.isAsExpression(n) ||
        ts.isNonNullExpression(n) ||
        ts.isSatisfiesExpression(n) ||
        ts.isTypeAssertionExpression(n))
    ) {
      return keep(n, visit(n.expression))
    }
    if (map_external && ts.isPropertyAccessExpression(n)) {
      const ext = map_external(n)
      if (ext) return keep(n, ext)
    }
    if (ts.isIdentifier(n)) {
      if (expr_map?.has(n.text)) return expr_map.get(n.text)!
      if (var_map?.has(n.text)) return keep(n, id(var_map.get(n.text)!))
      const ext = map_external?.(n)
      if (ext) return keep(n, ext)
      return clone ? keep(n, id(n.text)) : n
    }
    if (ts.isPropertyAccessExpression(n)) {
      const obj = visit(n.expression) as ts.Expression
      const prop = ts.isPrivateIdentifier(n.name) ? f.createPrivateIdentifier(n.name.text) : id(n.name.text)
      return keep(
        n,
        n.questionDotToken
          ? f.createPropertyAccessChain(obj, n.questionDotToken, prop)
          : f.createPropertyAccessExpression(obj, prop)
      )
    }
    if (ts.isShorthandPropertyAssignment(n)) {
      const sub =
        expr_map?.get(n.name.text) ??
        (var_map?.has(n.name.text) ? id(var_map.get(n.name.text)!) : undefined) ??
        map_external?.(n.name)
      if (sub) return f.createPropertyAssignment(id(n.name.text), sub)
    }
    if (ts.isPropertyAssignment(n)) {
      const name = ts.isComputedPropertyName(n.name)
        ? f.createComputedPropertyName(visit(n.name.expression) as ts.Expression)
        : clone
          ? ((clone_leaf(n.name) ?? n.name) as ts.PropertyName)
          : n.name
      return f.createPropertyAssignment(name, visit(n.initializer) as ts.Expression)
    }
    if (ts.isVariableDeclaration(n)) {
      return f.createVariableDeclaration(
        var_map ? map_bn(n.name) : n.name,
        undefined,
        clone ? undefined : n.type,
        n.initializer ? (visit(n.initializer) as ts.Expression) : undefined
      )
    }
    if (ts.isParameter(n)) {
      return f.createParameterDeclaration(
        undefined,
        n.dotDotDotToken,
        var_map ? map_bn(n.name) : n.name,
        undefined,
        clone ? undefined : n.type,
        n.initializer ? (visit(n.initializer) as ts.Expression) : undefined
      )
    }
    if (ts.isLabeledStatement(n)) {
      return f.createLabeledStatement(
        id(label_map?.get(n.label.text) ?? n.label.text),
        visit(n.statement) as ts.Statement
      )
    }
    if (ts.isBreakStatement(n) || ts.isContinueStatement(n)) {
      const lbl = n.label ? id(label_map?.get(n.label.text) ?? n.label.text) : undefined
      return ts.isBreakStatement(n) ? f.createBreakStatement(lbl) : f.createContinueStatement(lbl)
    }
    if (clone) {
      const leaf = clone_leaf(n)
      if (leaf) return leaf
    }
    const visited = ts.visitEachChild(n, visit, undefined)
    if (clone) ts.setTextRange(visited, { pos: -1, end: -1 })
    return keep(n, visited)
  }

  return visit(node) as T
}

function clone_leaf(n: ts.Node): ts.Node | undefined {
  if (ts.isIdentifier(n)) return id(n.text)
  if (ts.isNumericLiteral(n)) return f.createNumericLiteral(n.text)
  if (ts.isStringLiteral(n)) return f.createStringLiteral(n.text)
  if (ts.isNoSubstitutionTemplateLiteral(n)) return f.createNoSubstitutionTemplateLiteral(n.text)
  if (ts.isBigIntLiteral(n)) return f.createBigIntLiteral(n.text)
  if (ts.isRegularExpressionLiteral(n)) return f.createRegularExpressionLiteral(n.text)
  if (ts.isTemplateHead(n)) return f.createTemplateHead(n.text)
  if (ts.isTemplateMiddle(n)) return f.createTemplateMiddle(n.text)
  if (ts.isTemplateTail(n)) return f.createTemplateTail(n.text)
  if (ts.isPrivateIdentifier(n)) return f.createPrivateIdentifier(n.text)
  if (n.kind === ts.SyntaxKind.TrueKeyword) return f.createTrue()
  if (n.kind === ts.SyntaxKind.FalseKeyword) return f.createFalse()
  if (n.kind === ts.SyntaxKind.NullKeyword) return f.createNull()
  return undefined
}

// === Scope, Reference, Purity & Size Queries ===

export function collect_binding_names(bn: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(bn)) out.add(bn.text)
  else for (const e of bn.elements) if (!ts.isOmittedExpression(e)) collect_binding_names(e.name, out)
}

export function collect_top_decls(st: ts.Statement, out: Set<string>): void {
  if (ts.isVariableStatement(st)) {
    for (const d of st.declarationList.declarations) collect_binding_names(d.name, out)
  } else if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name) {
    out.add(st.name.text)
  }
}

export function collect_declared_names(root: ts.Node): Set<string> {
  const out = new Set<string>()
  const walk = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) || ts.isParameter(n)) collect_binding_names(n.name, out)
    else if ((ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n)) && n.name && n !== root) {
      out.add(n.name.text)
    } else if (ts.isCatchClause(n) && n.variableDeclaration) {
      collect_binding_names(n.variableDeclaration.name, out)
    }
    ts.forEachChild(n, walk)
  }
  walk(root)
  return out
}

export function collect_labels(root: ts.Node): Set<string> {
  const out = new Set<string>()
  const walk = (n: ts.Node): void => {
    if (ts.isFunctionLike(n) && n !== root) return
    if (ts.isLabeledStatement(n)) out.add(n.label.text)
    ts.forEachChild(n, walk)
  }
  walk(root)
  return out
}

export function collect_assigned_names(root: ts.Node): Set<string> {
  const out = new Set<string>()
  const mark = (n: ts.Node): void => {
    for (const k of collect_value_refs(n).keys()) out.add(k)
  }
  const walk = (n: ts.Node): void => {
    if (ts.isBinaryExpression(n) && is_assign_op(n.operatorToken.kind)) mark(n.left)
    else if (
      (ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) &&
      (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken)
    ) {
      mark(n.operand)
    } else if (
      (ts.isForOfStatement(n) || ts.isForInStatement(n)) &&
      !ts.isVariableDeclarationList(n.initializer)
    ) {
      mark(n.initializer)
    }
    ts.forEachChild(n, walk)
  }
  walk(root)
  return out
}

export function collect_value_refs(root: ts.Node): Map<string, number> {
  const out = new Map<string, number>()
  const bump = (k: string): void => {
    out.set(k, (out.get(k) ?? 0) + 1)
  }
  const walk = (n: ts.Node): void => {
    if (ts.isPropertyAccessExpression(n)) return walk(n.expression)
    if (ts.isPropertyAssignment(n)) {
      if (ts.isComputedPropertyName(n.name)) walk(n.name.expression)
      return walk(n.initializer)
    }
    if (ts.isShorthandPropertyAssignment(n)) {
      bump(n.name.text)
      if (n.objectAssignmentInitializer) walk(n.objectAssignmentInitializer)
      return
    }
    if (ts.isLabeledStatement(n)) return walk(n.statement)
    if (ts.isBreakStatement(n) || ts.isContinueStatement(n) || ts.isTypeNode(n)) return
    if (ts.isVariableDeclaration(n) || ts.isParameter(n)) {
      if (n.initializer) walk(n.initializer)
      return
    }
    if (ts.isIdentifier(n)) return bump(n.text)
    ts.forEachChild(n, walk)
  }
  walk(root)
  return out
}

export function is_pure_expr(expr: ts.Expression): boolean {
  const e = unwrap(expr)
  if (
    ts.isNumericLiteral(e) ||
    ts.isStringLiteral(e) ||
    ts.isNoSubstitutionTemplateLiteral(e) ||
    e.kind === ts.SyntaxKind.TrueKeyword ||
    e.kind === ts.SyntaxKind.FalseKeyword ||
    e.kind === ts.SyntaxKind.NullKeyword ||
    ts.isIdentifier(e) ||
    ts.isArrowFunction(e) ||
    ts.isFunctionExpression(e)
  ) {
    return true
  }
  if (ts.isPrefixUnaryExpression(e)) {
    return (
      e.operator !== ts.SyntaxKind.PlusPlusToken &&
      e.operator !== ts.SyntaxKind.MinusMinusToken &&
      is_pure_expr(e.operand)
    )
  }
  return (
    ts.isArrayLiteralExpression(e) &&
    e.elements.every(el => !ts.isSpreadElement(el) && is_pure_expr(el))
  )
}

export function is_side_effect_free(expr: ts.Expression): boolean {
  const e = unwrap(expr)
  if (is_pure_expr(e)) return true
  if (ts.isPropertyAccessExpression(e)) return is_side_effect_free(e.expression)
  if (ts.isElementAccessExpression(e)) {
    return is_side_effect_free(e.expression) && is_side_effect_free(e.argumentExpression)
  }
  return (
    ts.isBinaryExpression(e) &&
    !is_assign_op(e.operatorToken.kind) &&
    is_side_effect_free(e.left) &&
    is_side_effect_free(e.right)
  )
}

export function count_nodes(root: ts.Node): number {
  let n = 0
  const walk = (node: ts.Node): void => {
    n++
    ts.forEachChild(node, walk)
  }
  walk(root)
  return n
}

export function next_counter(sf: ts.SourceFile): number {
  let max = 0
  const re = /_(\d+)$/
  const walk = (n: ts.Node): void => {
    if (ts.isIdentifier(n)) {
      const m = re.exec(n.text)
      if (m) max = Math.max(max, Number(m[1]) + 1)
    }
    ts.forEachChild(n, walk)
  }
  walk(sf)
  return max
}
