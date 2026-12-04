// Fixed-Point Transformation Driver
// =================================

import ts from 'typescript'
import * as inline from './inline'
import * as option from './option'
import * as scope from './scope'
import * as simplify from './simplify'

const f = ts.factory

// === Types ===

export interface Transform_Result {
  readonly code: string
  readonly stats: option.Transform_Stats
}

// === Core SourceFile Transformer ===

export function transform_source_file(
  program: ts.Program,
  source_file: ts.SourceFile,
  options?: option.Transform_Options,
  shared_stats?: option.Transform_Stats
): { source_file: ts.SourceFile; stats: option.Transform_Stats } {
  const resolved = option.resolve_options(options)
  const stats = shared_stats ?? option.create_stats()

  if (scope.has_disable_file_directive(source_file)) {
    return { source_file, stats }
  }

  const state = scope.create_state(program, source_file, resolved, stats)
  let current = source_file

  // Fixed-point loop: inline generators/consumers/callbacks and simplify
  // until convergence. Defer array `for...of` lowering until after inlining
  // converges so nested generators over arrays fuse first.
  for (let iter = 0; iter < resolved.max_fixed_point_iters; iter++) {
    state.changed = false
    current = inline.inline_pass(current, state)
    current = simplify.simplify_pass(current, state, false)
    if (!state.changed) break
  }

  // Final pass: lower statically typed array `for...of` loops and clean up.
  if (resolved.lower_array_for_of) {
    state.changed = false
    current = simplify.simplify_pass(current, state, true)
    if (state.changed) {
      current = simplify.simplify_pass(current, state, false)
    }
  }

  // Inject synthetic cross-module imports only for aliases still referenced
  // in the final transformed AST.
  if (state.imports_needed.size > 0) {
    current = inject_needed_imports(current, state)
  }

  return { source_file: current, stats }
}

// === TypeScript Custom Transformer Factory ===

export function create_transformer(
  program: ts.Program,
  options?: option.Transform_Options,
  stats?: option.Transform_Stats
): ts.TransformerFactory<ts.SourceFile> {
  return () => source_file =>
    transform_source_file(program, source_file, options, stats).source_file
}

// === Emit Helpers ===

export function emit_file_js(
  program: ts.Program,
  source_file: ts.SourceFile,
  options?: option.Transform_Options
): Transform_Result {
  const stats = option.create_stats()
  let emitted = ''
  const transformer = create_transformer(program, options, stats)
  program.emit(
    source_file,
    (_file_name, text) => {
      emitted = text
    },
    undefined,
    false,
    { before: [transformer] }
  )
  return { code: emitted, stats }
}

export function emit_file_ts(
  program: ts.Program,
  source_file: ts.SourceFile,
  options?: option.Transform_Options
): Transform_Result {
  const { source_file: transformed, stats } = transform_source_file(
    program,
    source_file,
    options
  )
  const printer = ts.createPrinter({ newLine: ts.NewLineKind.LineFeed })
  return { code: printer.printFile(transformed), stats }
}

// Single-snippet convenience API for tests and tools.
export function transform_source(
  code: string,
  options?: option.Transform_Options & {
    readonly file_name?: string
    readonly extra_files?: Readonly<Record<string, string>>
  }
): Transform_Result {
  const file_name = options?.file_name ?? '/virtual/entry.ts'
  const files = new Map<string, string>([[file_name, code]])
  if (options?.extra_files) {
    for (const [k, v] of Object.entries(options.extra_files)) {
      files.set(k, v)
    }
  }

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
      if (content !== undefined) {
        return ts.createSourceFile(p, content, lang, true)
      }
      return base_host.getSourceFile(p, lang, on_err, should_create)
    },
    writeFile: () => {}
  }

  const program = ts.createProgram([...files.keys()], compiler_options, host)
  const sf = program.getSourceFile(file_name)
  if (!sf) {
    throw new Error(`Failed to load virtual source file: ${file_name}`)
  }
  return emit_file_js(program, sf, options)
}

// === Helpers ===

function inject_needed_imports(
  sf: ts.SourceFile,
  state: scope.Transform_State
): ts.SourceFile {
  const used = scope.collect_used_identifiers(sf)
  const added_imports: ts.ImportDeclaration[] = []

  for (const [target_file, ns_alias] of state.imports_needed) {
    if (!used.has(ns_alias)) continue
    const specifier = scope.make_relative_specifier(
      state.source_file.fileName,
      target_file
    )
    const clause = f.createImportClause(
      false,
      undefined,
      f.createNamespaceImport(f.createIdentifier(ns_alias))
    )
    added_imports.push(
      f.createImportDeclaration(
        undefined,
        clause,
        f.createStringLiteral(specifier)
      )
    )
  }

  if (added_imports.length === 0) return sf
  return f.updateSourceFile(sf, [...added_imports, ...sf.statements])
}
