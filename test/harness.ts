// Differential Test Harness
// =========================

import * as assert from 'node:assert/strict'
import * as path from 'node:path'
import ts from 'typescript'
import * as ungen from '../src/index'

// === Types ===

export interface Differential_Result<T = unknown> {
  readonly baseline: T
  readonly optimized: T
  readonly baseline_js: string
  readonly optimized_js: string
  readonly stats: ungen.Transform_Stats
}

export interface Compiled_Project {
  readonly baseline_files: ReadonlyMap<string, string>
  readonly optimized_files: ReadonlyMap<string, string>
  readonly stats: ungen.Transform_Stats
  load_baseline<T = Record<string, unknown>>(file_path: string): T
  load_optimized<T = Record<string, unknown>>(file_path: string): T
}

const lib_sf_cache = new Map<string, ts.SourceFile>()

// === Single-File Differential Runner ===

export function run_both<T = unknown>(
  ts_code: string,
  options?: ungen.Transform_Options
): Differential_Result<T> {
  const file_name = '/virtual/case.ts'
  const compiler_options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    esModuleInterop: true,
    noEmit: false
  }

  const base_host = ts.createCompilerHost(compiler_options)
  const host: ts.CompilerHost = {
    ...base_host,
    fileExists: p => p === file_name || base_host.fileExists(p),
    readFile: p => (p === file_name ? ts_code : base_host.readFile(p)),
    getSourceFile: (p, lang, on_err, should_create) => {
      if (p === file_name) {
        return ts.createSourceFile(p, ts_code, lang, true)
      }
      const cached = lib_sf_cache.get(p)
      if (cached) return cached
      const sf = base_host.getSourceFile(p, lang, on_err, should_create)
      if (sf && sf.isDeclarationFile) lib_sf_cache.set(p, sf)
      return sf
    },
    writeFile: () => {}
  }

  const program = ts.createProgram([file_name], compiler_options, host)
  const sf = program.getSourceFile(file_name)!

  let baseline_js = ''
  program.emit(sf, (_f, text) => {
    baseline_js = text
  })

  const stats = ungen.create_stats()
  let optimized_js = ''
  const transformer = ungen.create_transformer(
    program,
    { record_stats: true, ...options },
    stats
  )
  program.emit(
    sf,
    (_f, text) => {
      optimized_js = text
    },
    undefined,
    false,
    { before: [transformer] }
  )

  const baseline_mod = eval_cjs(baseline_js, new Map([[file_name, baseline_js]]), file_name)
  const optimized_mod = eval_cjs(optimized_js, new Map([[file_name, optimized_js]]), file_name)

  const run_base = baseline_mod.run as () => T
  const run_opt = optimized_mod.run as () => T

  const base_out = capture_outcome(run_base)
  const opt_out = capture_outcome(run_opt)

  if (base_out.threw || opt_out.threw) {
    const base_err = base_out.threw ? base_out.error : undefined
    const opt_err = opt_out.threw ? opt_out.error : undefined
    assert.equal(
      opt_out.threw,
      base_out.threw,
      `Exception mismatch.\nBaseline threw: ${base_err}\nOptimized threw: ${opt_err}\n--- Optimized JS ---\n${optimized_js}`
    )
    assert.equal(
      String(opt_err),
      String(base_err),
      `Error message mismatch.\n--- Optimized JS ---\n${optimized_js}`
    )
    return {
      baseline: base_err as T,
      optimized: opt_err as T,
      baseline_js,
      optimized_js,
      stats
    }
  }

  assert.deepEqual(
    opt_out.value,
    base_out.value,
    `Output mismatch!\n--- Optimized JS ---\n${optimized_js}`
  )

  return {
    baseline: base_out.value as T,
    optimized: opt_out.value as T,
    baseline_js,
    optimized_js,
    stats
  }
}

// === Multi-File Project Differential Compiler ===

export function compile_project(
  entry_files: readonly string[],
  options?: ungen.Transform_Options
): Compiled_Project {
  const abs_entries = entry_files.map(p => path.resolve(p))
  const compiler_options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    esModuleInterop: true,
    noEmit: false
  }

  const program = ts.createProgram(abs_entries, compiler_options)
  const baseline_files = new Map<string, string>()
  const optimized_files = new Map<string, string>()
  const stats = ungen.create_stats()
  const transformer = ungen.create_transformer(
    program,
    { record_stats: true, ...options },
    stats
  )

  for (const sf of program.getSourceFiles()) {
    if (sf.isDeclarationFile) continue
    program.emit(sf, (out_name, text) => {
      if (out_name.endsWith('.js')) {
        baseline_files.set(normalize_js_key(sf.fileName), text)
      }
    })
    program.emit(
      sf,
      (out_name, text) => {
        if (out_name.endsWith('.js')) {
          optimized_files.set(normalize_js_key(sf.fileName), text)
        }
      },
      undefined,
      false,
      { before: [transformer] }
    )
  }

  const base_cache = new Map<string, Record<string, unknown>>()
  const opt_cache = new Map<string, Record<string, unknown>>()

  return {
    baseline_files,
    optimized_files,
    stats,
    load_baseline<T = Record<string, unknown>>(file_path: string): T {
      const key = normalize_js_key(path.resolve(file_path))
      return load_from_map(key, baseline_files, base_cache) as T
    },
    load_optimized<T = Record<string, unknown>>(file_path: string): T {
      const key = normalize_js_key(path.resolve(file_path))
      return load_from_map(key, optimized_files, opt_cache) as T
    }
  }
}

// === Helpers ===

function normalize_js_key(file_path: string): string {
  return path.resolve(file_path).replace(/\.tsx?$/, '')
}

function load_from_map(
  key: string,
  files: ReadonlyMap<string, string>,
  cache: Map<string, Record<string, unknown>>
): Record<string, unknown> {
  const hit = cache.get(key)
  if (hit) return hit
  const js = files.get(key)
  if (js === undefined) {
    throw new Error(`Module not found in compiled map: ${key}`)
  }
  const mod_exports: Record<string, unknown> = {}
  const mod = { exports: mod_exports }
  cache.set(key, mod_exports)

  const local_require = (spec: string): unknown => {
    const resolved = normalize_js_key(path.resolve(path.dirname(key), spec))
    return load_from_map(resolved, files, cache)
  }

  const fn = new Function('exports', 'require', 'module', js)
  fn(mod.exports, local_require, mod)
  cache.set(key, mod.exports)
  return mod.exports
}

function eval_cjs(
  js: string,
  files: ReadonlyMap<string, string>,
  file_name: string
): Record<string, unknown> {
  const mod_exports: Record<string, unknown> = {}
  const mod = { exports: mod_exports }
  const local_require = (spec: string): unknown => {
    const resolved = path.resolve(path.dirname(file_name), spec)
    const code = files.get(resolved)
    if (!code) throw new Error(`Cannot resolve ${spec} from ${file_name}`)
    return eval_cjs(code, files, resolved)
  }
  const fn = new Function('exports', 'require', 'module', js)
  fn(mod.exports, local_require, mod)
  return mod.exports
}

function capture_outcome<T>(
  fn: () => T
): { threw: false; value: T } | { threw: true; error: unknown } {
  try {
    return { threw: false, value: fn() }
  } catch (error) {
    return { threw: true, error }
  }
}
