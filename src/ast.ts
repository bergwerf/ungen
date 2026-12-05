// AST State, Directives, Symbols, and Rewriting
// =============================================

import * as path from 'node:path'
import ts from 'typescript'

const f = ts.factory

// === Types ===

export interface Transform_Options {
  readonly max_inline_depth?: number
  readonly max_duplication?: number
  readonly max_consumer_nodes?: number
  readonly max_fixed_point_iters?: number
  readonly lower_array_for_of?: boolean
}

export interface Resolved_Options {
  readonly max_inline_depth: number
  readonly max_duplication: number
  readonly max_consumer_nodes: number
  readonly max_fixed_point_iters: number
  readonly lower_array_for_of: boolean
}

export interface Transform_Stats {
  generators_inlined: number
  consumers_inlined: number
  wrappers_inlined: number
  spreads_lowered: number
  callbacks_inlined: number
  tuples_eliminated: number
  array_loops_lowered: number
  sites_skipped: number
}

export interface State {
  readonly program: ts.Program
  readonly checker: ts.TypeChecker
  readonly source_file: ts.SourceFile
  readonly options: Resolved_Options
  readonly stats: Transform_Stats
  readonly node_decl: WeakMap<ts.Node, ts.FunctionLikeDeclaration>
  readonly node_is_array: WeakSet<ts.Node>
  readonly var_is_array: Set<string>
  readonly var_func: Map<string, ts.FunctionLikeDeclaration>
  readonly imports_needed: Map<string, string>
  readonly inline_stack: Set<ts.FunctionLikeDeclaration>
  readonly recursive_cache: WeakMap<ts.FunctionLikeDeclaration, boolean>
  readonly disabled_nodes: WeakSet<ts.Node>
  readonly disabled_files: WeakSet<ts.SourceFile>
  counter: number
  active_depth: number
  changed: boolean
}

export interface External_Ref {
  readonly file_path: string
  readonly export_name: string
}

export interface Rewrite_Opts {
  readonly var_map?: ReadonlyMap<string, string>
  readonly label_map?: ReadonlyMap<string, string>
  readonly expr_map?: ReadonlyMap<string, ts.Expression>
  readonly cross_module?: boolean
  readonly clone?: boolean
}

// === Options & State ===

export const default_options: Resolved_Options = {
  max_inline_depth: 10,
  max_duplication: 512,
  max_consumer_nodes: 140,
  max_fixed_point_iters: 16,
  lower_array_for_of: true
}

export const resolve_options = (o?: Transform_Options): Resolved_Options => ({
  ...default_options,
  ...o
})

export const create_stats = (): Transform_Stats => ({
  generators_inlined: 0,
  consumers_inlined: 0,
  wrappers_inlined: 0,
  spreads_lowered: 0,
  callbacks_inlined: 0,
  tuples_eliminated: 0,
  array_loops_lowered: 0,
  sites_skipped: 0
})

export function create_state(
  program: ts.Program,
  source_file: ts.SourceFile,
  options: Resolved_Options,
  stats: Transform_Stats
): State {
  const s: State = {
    program,
    checker: program.getTypeChecker(),
    source_file,
    options,
    stats,
    node_decl: new WeakMap(),
    node_is_array: new WeakSet(),
    var_is_array: new Set(),
    var_func: new Map(),
    imports_needed: new Map(),
    inline_stack: new Set(),
    recursive_cache: new WeakMap(),
    disabled_nodes: new WeakSet(),
    disabled_files: new WeakSet(),
    counter: next_counter(source_file),
    active_depth: 0,
    changed: false
  }
  scan_directives(source_file, s)
  return s
}

export const fresh = (s: State, base: string): string =>
  `_${base.replace(/[^a-zA-Z0-9_]/g, '') || 'v'}_${s.counter++}`

// === AST Builders & Predicates ===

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

export function copy_meta(from: ts.Node, to: ts.Node, s: State): void {
  if (from === to || !ts.isExpression(from) || !ts.isExpression(to)) return
  const d = s.node_decl.get(from)
  if (d) s.node_decl.set(to, d)
  if (s.node_is_array.has(from)) s.node_is_array.add(to)
}

// === Comment Directives (`// ungen-disable*`) ===

type Dir = 'file' | 'next' | 'off' | 'on'

export function has_disable_file(sf: ts.SourceFile): boolean {
  const first = sf.statements[0]
  const end = first ? first.getStart(sf) : sf.text.length
  const head = (ts.getLeadingCommentRanges(sf.text, 0) ?? []).filter(r => r.pos <= end)
  return (
    head.some(r => parse_dir(sf.text.slice(r.pos, r.end)) === 'file') ||
    (first ? node_dirs(first, sf).includes('file') : false)
  )
}

export function is_decl_disabled(s: State, decl: ts.FunctionLikeDeclaration): boolean {
  if (!is_original(decl)) return false
  const sf = decl.getSourceFile()
  if (!sf) return false
  if (has_disable_file(sf)) return true
  if (!s.disabled_files.has(sf)) scan_directives(sf, s)
  for (let c: ts.Node | undefined = decl; c && !ts.isSourceFile(c); c = c.parent) {
    if (s.disabled_nodes.has(c)) return true
  }
  return false
}

function scan_directives(sf: ts.SourceFile, s: State): void {
  s.disabled_files.add(sf)
  const walk_stmts = (stmts: readonly ts.Statement[]): void => {
    let off = false
    for (const stmt of stmts) {
      let next = false
      for (const d of node_dirs(stmt, sf)) {
        if (d === 'off') off = true
        else if (d === 'on') off = false
        else if (d === 'next') next = true
      }
      if (off || next) s.disabled_nodes.add(stmt)
      else walk(stmt)
    }
  }
  const walk = (n: ts.Node): void => {
    if (ts.isBlock(n) || ts.isModuleBlock(n) || ts.isCaseClause(n) || ts.isDefaultClause(n)) {
      walk_stmts(n.statements)
    } else {
      ts.forEachChild(n, walk)
    }
  }
  walk_stmts(sf.statements)
}

function node_dirs(n: ts.Node, sf: ts.SourceFile): Dir[] {
  if (n.pos < 0) return []
  return (ts.getLeadingCommentRanges(sf.text, n.pos) ?? [])
    .map(r => parse_dir(sf.text.slice(r.pos, r.end)))
    .filter((d): d is Dir => d !== undefined)
}

function parse_dir(raw: string): Dir | undefined {
  const b = raw.replace(/^\/\/|^\/\*|\*\/$/g, '').trim()
  if (/^ungen-disable-file\b/.test(b)) return 'file'
  if (/^ungen-disable-next-line\b/.test(b)) return 'next'
  if (/^ungen-disable\b/.test(b)) return 'off'
  if (/^ungen-enable\b/.test(b)) return 'on'
  return undefined
}

// === Symbol & Type Resolution ===

export function resolve_decl(
  s: State,
  expr: ts.Expression
): ts.FunctionLikeDeclaration | undefined {
  const u = unwrap(expr)
  if (ts.isFunctionExpression(u) || ts.isArrowFunction(u)) return u
  if (s.node_decl.has(u)) return s.node_decl.get(u)
  if (ts.isIdentifier(u) && s.var_func.has(u.text)) return s.var_func.get(u.text)
  if (!is_original(u)) return undefined

  const sym = s.checker.getSymbolAtLocation(u)
  if (!sym) return undefined
  const target = sym.flags & ts.SymbolFlags.Alias ? s.checker.getAliasedSymbol(sym) : sym
  for (const d of target.declarations ?? []) {
    if (ts.isParameter(d)) return undefined
    if (ts.isVariableDeclaration(d)) {
      if (ts.isVariableDeclarationList(d.parent) && !(d.parent.flags & ts.NodeFlags.Const)) {
        return undefined
      }
      const init = d.initializer ? unwrap(d.initializer) : undefined
      if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) return init
    }
    if (ts.isFunctionDeclaration(d) && d.body) return d
  }
  return undefined
}

export function is_array_expr(s: State, expr: ts.Expression): boolean {
  const u = unwrap(expr)
  if (ts.isArrayLiteralExpression(u) || s.node_is_array.has(u)) return true
  if (ts.isIdentifier(u) && s.var_is_array.has(u.text)) return true
  return is_original(u) && is_array_type(s.checker, s.checker.getTypeAtLocation(u))
}

function is_array_type(c: ts.TypeChecker, t: ts.Type): boolean {
  if (c.isArrayType(t) || c.isTupleType(t)) return true
  if (t.isUnion()) return t.types.length > 0 && t.types.every(x => is_array_type(c, x))
  const name = t.getSymbol()?.name
  return name === 'Array' || name === 'ReadonlyArray'
}

export function resolve_external_ref(
  checker: ts.TypeChecker,
  node: ts.Node
): External_Ref | 'global' | 'local' | 'unexportable' {
  if (!is_original(node)) return 'local'
  const sym = checker.getSymbolAtLocation(node)
  if (!sym) return 'global'
  const target = sym.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(sym) : sym
  const decl = target.valueDeclaration ?? target.declarations?.[0]
  if (!decl) return 'global'
  const sf = decl.getSourceFile()
  if (sf.isDeclarationFile) return 'global'
  for (let c: ts.Node | undefined = decl.parent; c && !ts.isSourceFile(c); c = c.parent) {
    if (ts.isFunctionLike(c) || ts.isBlock(c)) return 'local'
  }
  const host =
    ts.isVariableDeclaration(decl) &&
    ts.isVariableDeclarationList(decl.parent) &&
    ts.isVariableStatement(decl.parent.parent)
      ? decl.parent.parent
      : decl
  const mods = ts.canHaveModifiers(host) ? ts.getModifiers(host) : undefined
  if (!mods?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) return 'unexportable'
  const export_name = mods.some(m => m.kind === ts.SyntaxKind.DefaultKeyword)
    ? 'default'
    : target.name
  return { file_path: sf.fileName, export_name }
}

export function external_expr(s: State, ref: External_Ref): ts.Expression {
  let alias = s.imports_needed.get(ref.file_path)
  if (!alias) {
    alias = fresh(s, `mod_${path.basename(ref.file_path).replace(/\.tsx?$/, '')}`)
    s.imports_needed.set(ref.file_path, alias)
  }
  return f.createPropertyAccessExpression(id(alias), id(ref.export_name))
}

export function relative_spec(from: string, to: string): string {
  const rel = path.relative(path.dirname(from), to).replace(/\\/g, '/').replace(/\.tsx?$/, '')
  return rel.startsWith('.') ? rel : `./${rel}`
}

// === Unified AST Rewriter ===

export function rewrite_ast<T extends ts.Node>(node: T, s: State, opts: Rewrite_Opts): T {
  const { var_map, label_map, expr_map, cross_module = false } = opts
  const clone = opts.clone ?? Boolean(var_map || label_map || cross_module)

  const keep = (orig: ts.Node, next: ts.Node): ts.Node => {
    if (ts.isExpression(orig) && ts.isExpression(next)) {
      const d = resolve_decl(s, orig)
      if (d) s.node_decl.set(next, d)
      if (is_array_expr(s, orig)) s.node_is_array.add(next)
    }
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
    if (cross_module && ts.isPropertyAccessExpression(n) && is_original(n)) {
      const sym = s.checker.getSymbolAtLocation(n.expression)
      if (sym?.declarations?.some(ts.isNamespaceImport)) {
        const ref = resolve_external_ref(s.checker, n)
        if (typeof ref === 'object') return keep(n, external_expr(s, ref))
      }
    }
    if (ts.isIdentifier(n)) {
      if (expr_map?.has(n.text)) return expr_map.get(n.text)!
      if (var_map?.has(n.text)) return keep(n, id(var_map.get(n.text)!))
      if (cross_module && is_original(n)) {
        const ref = resolve_external_ref(s.checker, n)
        if (typeof ref === 'object') return keep(n, external_expr(s, ref))
      }
      return clone ? keep(n, id(n.text)) : n
    }
    if (ts.isPropertyAccessExpression(n)) {
      const obj = visit(n.expression) as ts.Expression
      const prop = ts.isPrivateIdentifier(n.name)
        ? f.createPrivateIdentifier(n.name.text)
        : id(n.name.text)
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
        (cross_module && is_original(n.name)
          ? (() => {
              const r = resolve_external_ref(s.checker, n.name)
              return typeof r === 'object' ? external_expr(s, r) : undefined
            })()
          : undefined)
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

// === Binding, Reference, Purity & Size Queries ===

export function collect_binding_names(bn: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(bn)) out.add(bn.text)
  else for (const e of bn.elements) if (!ts.isOmittedExpression(e)) collect_binding_names(e.name, out)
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

// Conservatively treats any identifier appearing on an assignment LHS as mutable.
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
  const u = unwrap(expr)
  if (
    ts.isNumericLiteral(u) ||
    ts.isStringLiteral(u) ||
    ts.isNoSubstitutionTemplateLiteral(u) ||
    u.kind === ts.SyntaxKind.TrueKeyword ||
    u.kind === ts.SyntaxKind.FalseKeyword ||
    u.kind === ts.SyntaxKind.NullKeyword ||
    ts.isIdentifier(u) ||
    ts.isArrowFunction(u) ||
    ts.isFunctionExpression(u)
  ) {
    return true
  }
  if (ts.isPrefixUnaryExpression(u)) {
    return (
      u.operator !== ts.SyntaxKind.PlusPlusToken &&
      u.operator !== ts.SyntaxKind.MinusMinusToken &&
      is_pure_expr(u.operand)
    )
  }
  return (
    ts.isArrayLiteralExpression(u) &&
    u.elements.every(e => !ts.isSpreadElement(e) && is_pure_expr(e))
  )
}

export function is_side_effect_free(expr: ts.Expression): boolean {
  const u = unwrap(expr)
  if (is_pure_expr(u)) return true
  if (ts.isPropertyAccessExpression(u)) return is_side_effect_free(u.expression)
  if (ts.isElementAccessExpression(u)) {
    return is_side_effect_free(u.expression) && is_side_effect_free(u.argumentExpression)
  }
  return (
    ts.isBinaryExpression(u) &&
    !is_assign_op(u.operatorToken.kind) &&
    is_side_effect_free(u.left) &&
    is_side_effect_free(u.right)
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

function next_counter(sf: ts.SourceFile): number {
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
