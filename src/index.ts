// ungen — Conservative Generator Inlining for TypeScript
// ======================================================

import ts from 'typescript'
import * as ast from './ast'
import * as inline from './inline'
import * as simplify from './simplify'

const f = ts.factory
const lib_cache = new Map<string, ts.SourceFile>()

// === Public Types ===

export type {
  Resolved_Options,
  Transform_Options,
  Transform_Stats
} from './ast'
export { create_stats, default_options, resolve_options } from './ast'

export interface Transform_Result {
  readonly code: string
  readonly stats: ast.Transform_Stats
}

// === Core Fixed-Point Driver ===

export function transform_source_file(
  program: ts.Program,
  source_file: ts.SourceFile,
  options?: ast.Transform_Options,
  shared_stats?: ast.Transform_Stats
): { source_file: ts.SourceFile; stats: ast.Transform_Stats } {
  const resolved = ast.resolve_options(options)
  const stats = shared_stats ?? ast.create_stats()
  if (ast.has_disable_file(source_file)) return { source_file, stats }

  const state = ast.create_state(program, source_file, resolved, stats)
  let current = source_file

  for (let i = 0; i < resolved.max_fixed_point_iters; i++) {
    state.changed = false
    current = inline.inline_pass(current, state)
    current = simplify.simplify_pass(current, state, false)
    if (!state.changed) break
  }

  if (resolved.lower_array_for_of) {
    state.changed = false
    current = simplify.simplify_pass(current, state, true)
    if (state.changed) current = simplify.simplify_pass(current, state, false)
  }

  if (state.imports_needed.size > 0) current = inject_imports(current, state)
  return { source_file: current, stats }
}

export const create_transformer = (
  program: ts.Program,
  options?: ast.Transform_Options,
  stats?: ast.Transform_Stats
): ts.TransformerFactory<ts.SourceFile> =>
  () => sf => transform_source_file(program, sf, options, stats).source_file

// === Emit Helpers ===

export function emit_file_js(
  program: ts.Program,
  source_file: ts.SourceFile,
  options?: ast.Transform_Options
): Transform_Result {
  const stats = ast.create_stats()
  let code = ''
  program.emit(
    source_file,
    (_name, text) => {
      code = text
    },
    undefined,
    false,
    { before: [create_transformer(program, options, stats)] }
  )
  return { code, stats }
}

export function transform_source(
  code: string,
  options?: ast.Transform_Options & {
    readonly file_name?: string
    readonly extra_files?: Readonly<Record<string, string>>
  }
): Transform_Result {
  const file_name = options?.file_name ?? '/virtual/entry.ts'
  const files = new Map<string, string>([
    [file_name, code],
    ...Object.entries(options?.extra_files ?? {})
  ])
  const compiler_options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    noEmit: false
  }
  const base_host = ts.createCompilerHost(compiler_options)
  const host: ts.CompilerHost = {
    ...base_host,
    fileExists: p => files.has(p) || base_host.fileExists(p),
    readFile: p => files.get(p) ?? base_host.readFile(p),
    getSourceFile: (p, lang, on_err, should_create) => {
      const content = files.get(p)
      if (content !== undefined) return ts.createSourceFile(p, content, lang, true)
      const hit = lib_cache.get(p)
      if (hit) return hit
      const sf = base_host.getSourceFile(p, lang, on_err, should_create)
      if (sf?.isDeclarationFile) lib_cache.set(p, sf)
      return sf
    },
    writeFile: () => {}
  }

  const program = ts.createProgram([...files.keys()], compiler_options, host)
  const sf = program.getSourceFile(file_name)
  if (!sf) throw new Error(`Failed to load source file: ${file_name}`)
  return emit_file_js(program, sf, options)
}

// === Synthetic Cross-Module Imports ===

function inject_imports(sf: ts.SourceFile, s: ast.State): ts.SourceFile {
  const used = new Set<string>()
  const walk = (n: ts.Node): void => {
    if (ts.isIdentifier(n)) used.add(n.text)
    ts.forEachChild(n, walk)
  }
  walk(sf)

  const imports: ts.ImportDeclaration[] = []
  for (const [target_file, alias] of s.imports_needed) {
    if (!used.has(alias)) continue
    imports.push(
      f.createImportDeclaration(
        undefined,
        f.createImportClause(false, undefined, f.createNamespaceImport(ast.id(alias))),
        f.createStringLiteral(ast.relative_spec(s.source_file.fileName, target_file))
      )
    )
  }
  return imports.length > 0
    ? f.updateSourceFile(sf, [...imports, ...sf.statements])
    : sf
}
