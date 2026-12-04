// Scope, Hygiene, Directives, and AST Utilities
// =============================================

import * as path from 'node:path'
import ts from 'typescript'
import type { Resolved_Options, Site_Event, Transform_Stats } from './option'

// === Types ===

export type Directive_Kind =
  | 'disable_file'
  | 'disable_next_line'
  | 'disable'
  | 'enable'

export interface Transform_State {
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
  readonly disabled_files_scanned: WeakSet<ts.SourceFile>
  counter: number
  active_depth: number
  changed: boolean
}

export interface External_Ref {
  readonly file_path: string
  readonly export_name: string
}

// === State Initialization ===

export function create_state(
  program: ts.Program,
  source_file: ts.SourceFile,
  options: Resolved_Options,
  stats: Transform_Stats
): Transform_State {
  const state: Transform_State = {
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
    disabled_files_scanned: new WeakSet(),
    counter: find_next_counter(source_file),
    active_depth: 0,
    changed: false
  }
  mark_disabled_nodes(source_file, state.disabled_nodes)
  state.disabled_files_scanned.add(source_file)
  return state
}

export function is_decl_disabled(
  state: Transform_State,
  decl: ts.FunctionLikeDeclaration
): boolean {
  if (!is_original_node(decl)) return false
  const sf = decl.getSourceFile()
  if (!sf) return false
  if (has_disable_file_directive(sf)) return true
  if (!state.disabled_files_scanned.has(sf)) {
    mark_disabled_nodes(sf, state.disabled_nodes)
    state.disabled_files_scanned.add(sf)
  }
  let cur: ts.Node | undefined = decl
  while (cur && !ts.isSourceFile(cur)) {
    if (state.disabled_nodes.has(cur)) return true
    cur = cur.parent
  }
  return false
}

export const fresh_name = (state: Transform_State, base: string): string => {
  const clean = base.replace(/[^a-zA-Z0-9_]/g, '') || 'v'
  return `_${clean}_${state.counter++}`
}

export const record_event = (
  state: Transform_State,
  event: Site_Event
): void => {
  if (state.options.record_stats) {
    state.stats.events.push(event)
  }
}

// === Directives ===

export function has_disable_file_directive(sf: ts.SourceFile): boolean {
  const text = sf.text
  const first_stmt = sf.statements[0]
  const scan_end = first_stmt ? first_stmt.getStart(sf) : text.length
  const ranges = ts.getLeadingCommentRanges(text, 0) ?? []
  for (const r of ranges) {
    if (r.pos > scan_end) break
    if (parse_directive(text.slice(r.pos, r.end)) === 'disable_file') {
      return true
    }
  }
  if (first_stmt) {
    for (const d of get_leading_directives(first_stmt, sf)) {
      if (d === 'disable_file') return true
    }
  }
  return false
}

export function mark_disabled_nodes(
  sf: ts.SourceFile,
  disabled: WeakSet<ts.Node>
): void {
  function visit_statements(stmts: readonly ts.Statement[]): void {
    let region_disabled = false
    for (const stmt of stmts) {
      const dirs = get_leading_directives(stmt, sf)
      let next_line_disabled = false
      for (const d of dirs) {
        if (d === 'disable') region_disabled = true
        else if (d === 'enable') region_disabled = false
        else if (d === 'disable_next_line') next_line_disabled = true
      }
      if (region_disabled || next_line_disabled) {
        disabled.add(stmt)
        continue
      }
      visit_node(stmt)
    }
  }

  function visit_node(node: ts.Node): void {
    if (ts.isBlock(node) || ts.isModuleBlock(node)) {
      visit_statements(node.statements)
      return
    }
    if (ts.isCaseClause(node) || ts.isDefaultClause(node)) {
      visit_statements(node.statements)
      return
    }
    ts.forEachChild(node, visit_node)
  }

  visit_statements(sf.statements)
}

function get_leading_directives(
  node: ts.Node,
  sf: ts.SourceFile
): Directive_Kind[] {
  if (node.pos < 0) return []
  const ranges = ts.getLeadingCommentRanges(sf.text, node.pos) ?? []
  const result: Directive_Kind[] = []
  for (const r of ranges) {
    const dir = parse_directive(sf.text.slice(r.pos, r.end))
    if (dir) result.push(dir)
  }
  return result
}

function parse_directive(raw: string): Directive_Kind | undefined {
  const body = raw
    .replace(/^\/\//, '')
    .replace(/^\/\*/, '')
    .replace(/\*\/$/, '')
    .trim()
  if (/^ungen-disable-file\b/.test(body)) return 'disable_file'
  if (/^ungen-disable-next-line\b/.test(body)) return 'disable_next_line'
  if (/^ungen-disable\b/.test(body)) return 'disable'
  if (/^ungen-enable\b/.test(body)) return 'enable'
  return undefined
}

// === Metadata Resolution & Propagation ===

export function get_resolved_decl(
  state: Transform_State,
  expr: ts.Expression
): ts.FunctionLikeDeclaration | undefined {
  const unwrapped = unwrap_parens(expr)
  if (
    ts.isFunctionExpression(unwrapped) ||
    ts.isArrowFunction(unwrapped)
  ) {
    return unwrapped
  }
  const cached = state.node_decl.get(unwrapped)
  if (cached) return cached
  if (ts.isIdentifier(unwrapped)) {
    const local_fn = state.var_func.get(unwrapped.text)
    if (local_fn) return local_fn
  }
  if (!is_original_node(unwrapped)) return undefined
  return resolve_callee_symbol(state.checker, unwrapped)
}

export function resolve_callee_symbol(
  checker: ts.TypeChecker,
  expr: ts.Expression
): ts.FunctionLikeDeclaration | undefined {
  const sym = checker.getSymbolAtLocation(expr)
  if (!sym) return undefined
  const target =
    sym.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(sym) : sym
  const decl = find_function_declaration(target)
  if (!decl) return undefined
  // Reject bindings that can be reassigned (`let f = ...`).
  if (is_mutable_binding(target)) return undefined
  return decl
}

function find_function_declaration(
  sym: ts.Symbol
): ts.FunctionLikeDeclaration | undefined {
  const decls = sym.declarations ?? []
  for (const d of decls) {
    if (ts.isFunctionDeclaration(d) && d.body) return d
    if (ts.isVariableDeclaration(d) && d.initializer) {
      const init = unwrap_parens(d.initializer)
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
        return init
      }
    }
  }
  return undefined
}

function is_mutable_binding(sym: ts.Symbol): boolean {
  for (const d of sym.declarations ?? []) {
    if (ts.isVariableDeclaration(d)) {
      const list = d.parent
      if (ts.isVariableDeclarationList(list)) {
        if (!(list.flags & ts.NodeFlags.Const)) return true
      }
    }
    if (ts.isParameter(d)) return true
  }
  return false
}

export function is_known_array_expr(
  state: Transform_State,
  expr: ts.Expression
): boolean {
  const u = unwrap_parens(expr)
  if (ts.isArrayLiteralExpression(u)) return true
  if (state.node_is_array.has(u)) return true
  if (ts.isIdentifier(u) && state.var_is_array.has(u.text)) return true
  if (!is_original_node(u)) return false
  const t = state.checker.getTypeAtLocation(u)
  return is_array_or_tuple_type(state.checker, t)
}

export function is_array_or_tuple_type(
  checker: ts.TypeChecker,
  type: ts.Type
): boolean {
  if (checker.isArrayType(type) || checker.isTupleType(type)) return true
  if (type.isUnion()) {
    return (
      type.types.length > 0 &&
      type.types.every(t => is_array_or_tuple_type(checker, t))
    )
  }
  const sym = type.getSymbol()
  if (sym && (sym.name === 'Array' || sym.name === 'ReadonlyArray')) {
    return true
  }
  return false
}

export const is_original_node = (node: ts.Node): boolean =>
  node.pos >= 0 &&
  node.end >= 0 &&
  (ts.isSourceFile(node) || Boolean(node.parent))

export function unwrap_parens(expr: ts.Expression): ts.Expression {
  let cur = expr
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    ts.isSatisfiesExpression(cur)
  ) {
    cur = cur.expression
  }
  return cur
}

// === External Reference Resolution ===

export function resolve_external_ref(
  checker: ts.TypeChecker,
  node: ts.Node
): External_Ref | 'global' | 'local' | 'unexportable' {
  if (!is_original_node(node)) return 'local'
  const sym = checker.getSymbolAtLocation(node)
  if (!sym) return 'global'
  const target =
    sym.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(sym) : sym
  const decl = target.valueDeclaration ?? target.declarations?.[0]
  if (!decl) return 'global'
  const decl_sf = decl.getSourceFile()
  if (decl_sf.isDeclarationFile) return 'global'

  // Check if declared in a local function/block scope rather than module scope.
  if (is_local_declaration(decl)) return 'local'

  // Module-level declaration: check whether it is exported.
  const export_name = get_exported_name(decl, target)
  if (!export_name) return 'unexportable'
  return { file_path: decl_sf.fileName, export_name }
}

function is_local_declaration(decl: ts.Declaration): boolean {
  let cur: ts.Node | undefined = decl.parent
  while (cur) {
    if (ts.isFunctionLike(cur) || ts.isBlock(cur)) return true
    if (ts.isSourceFile(cur)) return false
    cur = cur.parent
  }
  return false
}

function get_exported_name(
  decl: ts.Declaration,
  sym: ts.Symbol
): string | undefined {
  if (ts.canHaveModifiers(decl)) {
    const mods = ts.getModifiers(decl)
    if (mods?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) {
      if (mods.some(m => m.kind === ts.SyntaxKind.DefaultKeyword)) {
        return 'default'
      }
      return sym.name
    }
  }
  if (
    ts.isVariableDeclaration(decl) &&
    ts.isVariableDeclarationList(decl.parent) &&
    ts.isVariableStatement(decl.parent.parent)
  ) {
    const mods = ts.getModifiers(decl.parent.parent)
    if (mods?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) {
      return sym.name
    }
  }
  return undefined
}

export function allocate_import_namespace(
  state: Transform_State,
  file_path: string
): string {
  const existing = state.imports_needed.get(file_path)
  if (existing) return existing
  const base = path.basename(file_path).replace(/\.tsx?$/, '')
  const alias = fresh_name(state, `mod_${base}`)
  state.imports_needed.set(file_path, alias)
  return alias
}

export function create_external_ref_expr(
  state: Transform_State,
  ref: External_Ref
): ts.Expression {
  const ns = allocate_import_namespace(state, ref.file_path)
  return ts.factory.createPropertyAccessExpression(
    ts.factory.createIdentifier(ns),
    ts.factory.createIdentifier(ref.export_name)
  )
}

export function make_relative_specifier(
  from_file: string,
  to_file: string
): string {
  let rel = path.relative(path.dirname(from_file), to_file)
  rel = rel.replace(/\\/g, '/')
  rel = rel.replace(/\.tsx?$/, '')
  if (!rel.startsWith('.')) rel = `./${rel}`
  return rel
}

// === Binding Collection & Alpha-Renaming ===

export function collect_binding_names(
  name: ts.BindingName,
  out: Set<string>
): void {
  if (ts.isIdentifier(name)) {
    out.add(name.text)
    return
  }
  for (const el of name.elements) {
    if (ts.isOmittedExpression(el)) continue
    collect_binding_names(el.name, out)
  }
}

export function collect_declared_names(root: ts.Node): Set<string> {
  const names = new Set<string>()
  function visit(node: ts.Node): void {
    if (ts.isVariableDeclaration(node)) {
      collect_binding_names(node.name, names)
    } else if (ts.isParameter(node)) {
      collect_binding_names(node.name, names)
    } else if (
      (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) &&
      node.name &&
      node !== root
    ) {
      names.add(node.name.text)
    } else if (ts.isCatchClause(node) && node.variableDeclaration) {
      collect_binding_names(node.variableDeclaration.name, names)
    }
    ts.forEachChild(node, visit)
  }
  visit(root)
  return names
}

export function collect_declared_labels(root: ts.Node): Set<string> {
  const labels = new Set<string>()
  function visit(node: ts.Node): void {
    if (ts.isFunctionLike(node) && node !== root) return
    if (ts.isLabeledStatement(node)) {
      labels.add(node.label.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(root)
  return labels
}

export function collect_assigned_names(root: ts.Node): Set<string> {
  const assigned = new Set<string>()
  function mark_target(expr: ts.Expression): void {
    if (ts.isIdentifier(expr)) {
      assigned.add(expr.text)
    } else if (ts.isParenthesizedExpression(expr)) {
      mark_target(expr.expression)
    } else if (ts.isArrayLiteralExpression(expr)) {
      for (const el of expr.elements) {
        if (ts.isSpreadElement(el)) mark_target(el.expression)
        else if (!ts.isOmittedExpression(el)) mark_target(el)
      }
    } else if (ts.isObjectLiteralExpression(expr)) {
      for (const prop of expr.properties) {
        if (ts.isShorthandPropertyAssignment(prop)) {
          assigned.add(prop.name.text)
        } else if (ts.isPropertyAssignment(prop)) {
          mark_target(prop.initializer)
        } else if (ts.isSpreadAssignment(prop)) {
          mark_target(prop.expression)
        }
      }
    }
  }
  function visit(node: ts.Node): void {
    if (
      ts.isBinaryExpression(node) &&
      is_assignment_operator(node.operatorToken.kind)
    ) {
      mark_target(node.left)
    } else if (
      (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken ||
        node.operator === ts.SyntaxKind.MinusMinusToken)
    ) {
      mark_target(node.operand)
    } else if (
      (ts.isForOfStatement(node) || ts.isForInStatement(node)) &&
      !ts.isVariableDeclarationList(node.initializer)
    ) {
      mark_target(node.initializer)
    }
    ts.forEachChild(node, visit)
  }
  visit(root)
  return assigned
}

export function is_assignment_operator(kind: ts.SyntaxKind): boolean {
  return (
    kind === ts.SyntaxKind.EqualsToken ||
    kind === ts.SyntaxKind.PlusEqualsToken ||
    kind === ts.SyntaxKind.MinusEqualsToken ||
    kind === ts.SyntaxKind.AsteriskEqualsToken ||
    kind === ts.SyntaxKind.SlashEqualsToken ||
    kind === ts.SyntaxKind.PercentEqualsToken ||
    kind === ts.SyntaxKind.AsteriskAsteriskEqualsToken ||
    kind === ts.SyntaxKind.LessThanLessThanEqualsToken ||
    kind === ts.SyntaxKind.GreaterThanGreaterThanEqualsToken ||
    kind === ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken ||
    kind === ts.SyntaxKind.AmpersandEqualsToken ||
    kind === ts.SyntaxKind.BarEqualsToken ||
    kind === ts.SyntaxKind.CaretEqualsToken ||
    kind === ts.SyntaxKind.AmpersandAmpersandEqualsToken ||
    kind === ts.SyntaxKind.BarBarEqualsToken ||
    kind === ts.SyntaxKind.QuestionQuestionEqualsToken
  )
}

export function clone_and_rename<T extends ts.Node>(
  node: T,
  var_map: ReadonlyMap<string, string>,
  label_map: ReadonlyMap<string, string>,
  state: Transform_State,
  cross_module: boolean
): T {
  const f = ts.factory

  function transform_binding_name(bn: ts.BindingName): ts.BindingName {
    if (ts.isIdentifier(bn)) {
      const mapped = var_map.get(bn.text)
      return f.createIdentifier(mapped ?? bn.text)
    }
    if (ts.isArrayBindingPattern(bn)) {
      return f.createArrayBindingPattern(
        bn.elements.map(el => {
          if (ts.isOmittedExpression(el)) return f.createOmittedExpression()
          return f.createBindingElement(
            el.dotDotDotToken,
            undefined,
            transform_binding_name(el.name),
            el.initializer ? (visit(el.initializer) as ts.Expression) : undefined
          )
        })
      )
    }
    return f.createObjectBindingPattern(
      bn.elements.map(el => {
        const mapped_name = transform_binding_name(el.name)
        let prop_name: ts.PropertyName | undefined = el.propertyName
        if (!prop_name && ts.isIdentifier(el.name) && var_map.has(el.name.text)) {
          // `{ a }` renamed to `{ a: _a_1 }` to preserve property key!
          prop_name = f.createIdentifier(el.name.text)
        } else if (prop_name && ts.isComputedPropertyName(prop_name)) {
          prop_name = f.createComputedPropertyName(
            visit(prop_name.expression) as ts.Expression
          )
        }
        return f.createBindingElement(
          el.dotDotDotToken,
          prop_name,
          mapped_name,
          el.initializer ? (visit(el.initializer) as ts.Expression) : undefined
        )
      })
    )
  }

  function preserve_meta(orig: ts.Node, fresh: ts.Node): ts.Node {
    if (ts.isExpression(orig) && ts.isExpression(fresh)) {
      const decl = get_resolved_decl(state, orig)
      if (decl) state.node_decl.set(fresh, decl)
      if (is_known_array_expr(state, orig)) state.node_is_array.add(fresh)
    }
    return fresh
  }

  function visit(n: ts.Node): ts.Node {
    // Strip TypeScript-only assertion wrappers when cloning.
    if (
      ts.isAsExpression(n) ||
      ts.isNonNullExpression(n) ||
      ts.isSatisfiesExpression(n) ||
      ts.isTypeAssertionExpression(n)
    ) {
      const inner = visit(n.expression)
      return preserve_meta(n, inner)
    }

    // Handle cross-module namespace property access (e.g. `ord.map`, `it.indices`).
    if (cross_module && ts.isPropertyAccessExpression(n) && is_original_node(n)) {
      const obj_sym = state.checker.getSymbolAtLocation(n.expression)
      const is_ns_import =
        obj_sym &&
        obj_sym.declarations?.some(d => ts.isNamespaceImport(d))
      if (is_ns_import) {
        const ref = resolve_external_ref(state.checker, n)
        if (typeof ref === 'object') {
          const ext_expr = create_external_ref_expr(state, ref)
          return preserve_meta(n, ext_expr)
        }
      }
    }

    if (ts.isIdentifier(n)) {
      const mapped = var_map.get(n.text)
      if (mapped !== undefined) {
        const id = f.createIdentifier(mapped)
        return preserve_meta(n, id)
      }
      if (cross_module && is_original_node(n)) {
        const ref = resolve_external_ref(state.checker, n)
        if (typeof ref === 'object') {
          const ext_expr = create_external_ref_expr(state, ref)
          return preserve_meta(n, ext_expr)
        }
      }
      const id = f.createIdentifier(n.text)
      return preserve_meta(n, id)
    }

    if (ts.isPropertyAccessExpression(n)) {
      const expr = visit(n.expression) as ts.Expression
      const name = ts.isPrivateIdentifier(n.name)
        ? f.createPrivateIdentifier(n.name.text)
        : f.createIdentifier(n.name.text)
      const fresh = n.questionDotToken
        ? f.createPropertyAccessChain(expr, n.questionDotToken, name)
        : f.createPropertyAccessExpression(expr, name)
      return preserve_meta(n, fresh)
    }

    if (ts.isShorthandPropertyAssignment(n)) {
      const mapped = var_map.get(n.name.text)
      if (mapped !== undefined) {
        return f.createPropertyAssignment(
          f.createIdentifier(n.name.text),
          f.createIdentifier(mapped)
        )
      }
      if (cross_module && is_original_node(n.name)) {
        const ref = resolve_external_ref(state.checker, n.name)
        if (typeof ref === 'object') {
          return f.createPropertyAssignment(
            f.createIdentifier(n.name.text),
            create_external_ref_expr(state, ref)
          )
        }
      }
      return f.createShorthandPropertyAssignment(
        f.createIdentifier(n.name.text),
        n.objectAssignmentInitializer
          ? (visit(n.objectAssignmentInitializer) as ts.Expression)
          : undefined
      )
    }

    if (ts.isPropertyAssignment(n)) {
      const name = ts.isComputedPropertyName(n.name)
        ? f.createComputedPropertyName(
            visit(n.name.expression) as ts.Expression
          )
        : clone_property_name(n.name)
      return f.createPropertyAssignment(
        name,
        visit(n.initializer) as ts.Expression
      )
    }

    if (ts.isVariableDeclaration(n)) {
      return f.createVariableDeclaration(
        transform_binding_name(n.name),
        undefined,
        undefined,
        n.initializer ? (visit(n.initializer) as ts.Expression) : undefined
      )
    }

    if (ts.isParameter(n)) {
      return f.createParameterDeclaration(
        undefined,
        n.dotDotDotToken,
        transform_binding_name(n.name),
        undefined,
        undefined,
        n.initializer ? (visit(n.initializer) as ts.Expression) : undefined
      )
    }

    if (ts.isCallExpression(n)) {
      const expr = visit(n.expression) as ts.Expression
      const args = n.arguments.map(a => visit(a) as ts.Expression)
      const fresh = n.questionDotToken
        ? f.createCallChain(expr, n.questionDotToken, undefined, args)
        : f.createCallExpression(expr, undefined, args)
      return preserve_meta(n, fresh)
    }

    if (ts.isNewExpression(n)) {
      const expr = visit(n.expression) as ts.Expression
      const args = n.arguments?.map(a => visit(a) as ts.Expression)
      const fresh = f.createNewExpression(expr, undefined, args)
      return preserve_meta(n, fresh)
    }

    if (ts.isLabeledStatement(n)) {
      const mapped = label_map.get(n.label.text) ?? n.label.text
      return f.createLabeledStatement(
        f.createIdentifier(mapped),
        visit(n.statement) as ts.Statement
      )
    }

    if (ts.isBreakStatement(n)) {
      const lbl = n.label
        ? f.createIdentifier(label_map.get(n.label.text) ?? n.label.text)
        : undefined
      return f.createBreakStatement(lbl)
    }

    if (ts.isContinueStatement(n)) {
      const lbl = n.label
        ? f.createIdentifier(label_map.get(n.label.text) ?? n.label.text)
        : undefined
      return f.createContinueStatement(lbl)
    }

    if (ts.isArrowFunction(n)) {
      return f.createArrowFunction(
        n.modifiers,
        undefined,
        n.parameters.map(p => visit(p) as ts.ParameterDeclaration),
        undefined,
        n.equalsGreaterThanToken,
        visit(n.body) as ts.ConciseBody
      )
    }

    if (ts.isFunctionExpression(n)) {
      const name = n.name
        ? f.createIdentifier(var_map.get(n.name.text) ?? n.name.text)
        : undefined
      return f.createFunctionExpression(
        n.modifiers,
        n.asteriskToken,
        name,
        undefined,
        n.parameters.map(p => visit(p) as ts.ParameterDeclaration),
        undefined,
        visit(n.body) as ts.Block
      )
    }

    if (ts.isFunctionDeclaration(n)) {
      const name = n.name
        ? f.createIdentifier(var_map.get(n.name.text) ?? n.name.text)
        : undefined
      return f.createFunctionDeclaration(
        undefined,
        n.asteriskToken,
        name,
        undefined,
        n.parameters.map(p => visit(p) as ts.ParameterDeclaration),
        undefined,
        n.body ? (visit(n.body) as ts.Block) : undefined
      )
    }

    if (ts.isNumericLiteral(n)) {
      return f.createNumericLiteral(n.text)
    }
    if (ts.isStringLiteral(n)) {
      return f.createStringLiteral(n.text)
    }
    if (ts.isNoSubstitutionTemplateLiteral(n)) {
      return f.createNoSubstitutionTemplateLiteral(n.text)
    }
    if (ts.isBigIntLiteral(n)) {
      return f.createBigIntLiteral(n.text)
    }
    if (ts.isRegularExpressionLiteral(n)) {
      return f.createRegularExpressionLiteral(n.text)
    }
    if (ts.isTemplateHead(n)) {
      return f.createTemplateHead(n.text)
    }
    if (ts.isTemplateMiddle(n)) {
      return f.createTemplateMiddle(n.text)
    }
    if (ts.isTemplateTail(n)) {
      return f.createTemplateTail(n.text)
    }
    if (n.kind === ts.SyntaxKind.TrueKeyword) return f.createTrue()
    if (n.kind === ts.SyntaxKind.FalseKeyword) return f.createFalse()
    if (n.kind === ts.SyntaxKind.NullKeyword) return f.createNull()

    const res = ts.visitEachChild(n, visit, undefined)
    ts.setTextRange(res, { pos: -1, end: -1 })
    return preserve_meta(n, res)
  }

  return visit(node) as T
}

function clone_property_name(name: ts.PropertyName): ts.PropertyName {
  const f = ts.factory
  if (ts.isIdentifier(name)) return f.createIdentifier(name.text)
  if (ts.isStringLiteral(name)) return f.createStringLiteral(name.text)
  if (ts.isNumericLiteral(name)) return f.createNumericLiteral(name.text)
  if (ts.isPrivateIdentifier(name)) return f.createPrivateIdentifier(name.text)
  return name
}

// === Purity & AST Size Helpers ===

export function is_pure_expression(expr: ts.Expression): boolean {
  const u = unwrap_parens(expr)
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
      is_pure_expression(u.operand)
    )
  }
  if (ts.isArrayLiteralExpression(u)) {
    return u.elements.every(
      e => !ts.isSpreadElement(e) && is_pure_expression(e)
    )
  }
  return false
}

export function is_side_effect_free_arg(expr: ts.Expression): boolean {
  const u = unwrap_parens(expr)
  if (is_pure_expression(u)) return true
  if (ts.isPropertyAccessExpression(u)) {
    return is_side_effect_free_arg(u.expression)
  }
  if (ts.isElementAccessExpression(u)) {
    return (
      is_side_effect_free_arg(u.expression) &&
      is_side_effect_free_arg(u.argumentExpression)
    )
  }
  if (ts.isBinaryExpression(u) && !is_assignment_operator(u.operatorToken.kind)) {
    return (
      is_side_effect_free_arg(u.left) && is_side_effect_free_arg(u.right)
    )
  }
  return false
}

export function count_ast_nodes(root: ts.Node): number {
  let count = 0
  function visit(node: ts.Node): void {
    count++
    ts.forEachChild(node, visit)
  }
  visit(root)
  return count
}

export function collect_used_identifiers(root: ts.Node): Set<string> {
  const used = new Set<string>()
  function visit(node: ts.Node): void {
    if (ts.isIdentifier(node)) {
      used.add(node.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(root)
  return used
}

export function collect_value_identifier_refs(
  root: ts.Node,
  out: Map<string, number>
): void {
  function visit(node: ts.Node): void {
    if (ts.isPropertyAccessExpression(node)) {
      visit(node.expression)
      return
    }
    if (ts.isPropertyAssignment(node)) {
      if (ts.isComputedPropertyName(node.name)) visit(node.name.expression)
      visit(node.initializer)
      return
    }
    if (ts.isShorthandPropertyAssignment(node)) {
      out.set(node.name.text, (out.get(node.name.text) ?? 0) + 1)
      if (node.objectAssignmentInitializer) {
        visit(node.objectAssignmentInitializer)
      }
      return
    }
    if (ts.isLabeledStatement(node)) {
      visit(node.statement)
      return
    }
    if (ts.isBreakStatement(node) || ts.isContinueStatement(node)) {
      return
    }
    if (ts.isVariableDeclaration(node)) {
      if (node.initializer) visit(node.initializer)
      return
    }
    if (ts.isParameter(node)) {
      if (node.initializer) visit(node.initializer)
      return
    }
    if (ts.isTypeNode(node)) {
      return
    }
    if (ts.isIdentifier(node)) {
      out.set(node.text, (out.get(node.text) ?? 0) + 1)
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(root)
}

// === Helpers ===

function find_next_counter(sf: ts.SourceFile): number {
  let max = 0
  const re = /_(\d+)$/
  function visit(node: ts.Node): void {
    if (ts.isIdentifier(node)) {
      const m = re.exec(node.text)
      if (m) {
        const n = Number(m[1])
        if (n >= max) max = n + 1
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return max
}
