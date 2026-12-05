// Transform State, TypeChecker Lookups, and Cross-Module Imports
// ==============================================================

import * as path from 'node:path'
import ts from 'typescript'
import * as ast from './ast'
import * as dir from './directive'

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
  readonly directives: dir.Directive_Tracker
  readonly node_decl: WeakMap<ts.Node, ts.FunctionLikeDeclaration>
  readonly node_is_array: WeakSet<ts.Node>
  readonly var_is_array: Set<string>
  readonly var_func: Map<string, ts.FunctionLikeDeclaration>
  readonly imports_needed: Map<string, string>
  readonly inline_stack: Set<ts.FunctionLikeDeclaration>
  readonly recursive_cache: WeakMap<ts.FunctionLikeDeclaration, boolean>
  counter: number
  active_depth: number
  changed: boolean
}

export interface External_Ref {
  readonly file_path: string
  readonly export_name: string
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
  return {
    program,
    checker: program.getTypeChecker(),
    source_file,
    options,
    stats,
    directives: dir.create_directive_tracker(source_file),
    node_decl: new WeakMap(),
    node_is_array: new WeakSet(),
    var_is_array: new Set(),
    var_func: new Map(),
    imports_needed: new Map(),
    inline_stack: new Set(),
    recursive_cache: new WeakMap(),
    counter: ast.next_counter(source_file),
    active_depth: 0,
    changed: false
  }
}

export const fresh = (s: State, base: string): string =>
  `_${base.replace(/[^a-zA-Z0-9_]/g, '') || 'v'}_${s.counter++}`

export function copy_meta(from: ts.Node, to: ts.Node, s: State): void {
  if (from === to || !ts.isExpression(from) || !ts.isExpression(to)) return
  const d = s.node_decl.get(from)
  if (d) s.node_decl.set(to, d)
  if (s.node_is_array.has(from)) s.node_is_array.add(to)
}

// === TypeChecker Lookups ===

export function resolve_decl(
  s: State,
  expr: ts.Expression
): ts.FunctionLikeDeclaration | undefined {
  const e = ast.unwrap(expr)
  if (ts.isFunctionExpression(e) || ts.isArrowFunction(e)) return e
  if (s.node_decl.has(e)) return s.node_decl.get(e)
  if (ts.isIdentifier(e) && s.var_func.has(e.text)) return s.var_func.get(e.text)
  if (!ast.is_original(e)) return undefined

  const sym = s.checker.getSymbolAtLocation(e)
  if (!sym) return undefined
  const target = sym.flags & ts.SymbolFlags.Alias ? s.checker.getAliasedSymbol(sym) : sym
  for (const d of target.declarations ?? []) {
    if (ts.isParameter(d)) return undefined
    if (ts.isVariableDeclaration(d)) {
      if (ts.isVariableDeclarationList(d.parent) && !(d.parent.flags & ts.NodeFlags.Const)) {
        return undefined
      }
      const init = d.initializer ? ast.unwrap(d.initializer) : undefined
      if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) return init
    }
    if (ts.isFunctionDeclaration(d) && d.body) return d
  }
  return undefined
}

export function is_array_expr(s: State, expr: ts.Expression): boolean {
  const e = ast.unwrap(expr)
  if (ts.isArrayLiteralExpression(e) || s.node_is_array.has(e)) return true
  if (ts.isIdentifier(e) && s.var_is_array.has(e.text)) return true
  return ast.is_original(e) && is_array_type(s.checker, s.checker.getTypeAtLocation(e))
}

function is_array_type(c: ts.TypeChecker, t: ts.Type): boolean {
  if (c.isArrayType(t) || c.isTupleType(t)) return true
  if (t.isUnion()) return t.types.length > 0 && t.types.every(x => is_array_type(c, x))
  const name = t.getSymbol()?.name
  return name === 'Array' || name === 'ReadonlyArray'
}

// === Cross-Module References & State-Aware AST Rewrite ===

export function resolve_external_ref(
  checker: ts.TypeChecker,
  node: ts.Node
): External_Ref | 'global' | 'local' | 'unexportable' {
  if (!ast.is_original(node)) return 'local'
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

export function rewrite<T extends ts.Node>(
  node: T,
  s: State,
  opts: {
    readonly var_map?: ReadonlyMap<string, string>
    readonly label_map?: ReadonlyMap<string, string>
    readonly expr_map?: ReadonlyMap<string, ts.Expression>
    readonly cross_module?: boolean
    readonly clone?: boolean
  }
): T {
  const map_external = opts.cross_module
    ? (n: ts.Node): ts.Expression | undefined => {
        if (!ast.is_original(n)) return undefined
        if (ts.isPropertyAccessExpression(n)) {
          const sym = s.checker.getSymbolAtLocation(n.expression)
          if (!sym?.declarations?.some(ts.isNamespaceImport)) return undefined
        }
        const ref = resolve_external_ref(s.checker, n)
        if (typeof ref !== 'object') return undefined
        let alias = s.imports_needed.get(ref.file_path)
        if (!alias) {
          alias = fresh(s, `mod_${path.basename(ref.file_path).replace(/\.tsx?$/, '')}`)
          s.imports_needed.set(ref.file_path, alias)
        }
        return f.createPropertyAccessExpression(ast.id(alias), ast.id(ref.export_name))
      }
    : undefined

  return ast.rewrite_node(node, {
    var_map: opts.var_map,
    label_map: opts.label_map,
    expr_map: opts.expr_map,
    clone: opts.clone ?? Boolean(opts.var_map || opts.label_map || opts.cross_module),
    map_external,
    keep_meta: (orig, next) => {
      if (ts.isExpression(orig) && ts.isExpression(next)) {
        const d = resolve_decl(s, orig)
        if (d) s.node_decl.set(next, d)
        if (is_array_expr(s, orig)) s.node_is_array.add(next)
      }
    }
  })
}

export function inject_imports(sf: ts.SourceFile, s: State): ts.SourceFile {
  const used = new Set<string>()
  const walk = (n: ts.Node): void => {
    if (ts.isIdentifier(n)) used.add(n.text)
    ts.forEachChild(n, walk)
  }
  walk(sf)

  const imports: ts.ImportDeclaration[] = []
  for (const [target_file, alias] of s.imports_needed) {
    if (!used.has(alias)) continue
    const rel = path
      .relative(path.dirname(s.source_file.fileName), target_file)
      .replace(/\\/g, '/')
      .replace(/\.tsx?$/, '')
    imports.push(
      f.createImportDeclaration(
        undefined,
        f.createImportClause(false, undefined, f.createNamespaceImport(ast.id(alias))),
        f.createStringLiteral(rel.startsWith('.') ? rel : `./${rel}`)
      )
    )
  }
  return imports.length > 0 ? f.updateSourceFile(sf, [...imports, ...sf.statements]) : sf
}
