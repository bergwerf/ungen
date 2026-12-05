// Vite / Rollup Plugin for ungen
// ==============================

import * as path from 'node:path'
import ts from 'typescript'
import type { Plugin } from 'vite'
import type { Transform_Options, Transform_Stats } from './index'
import { emit_file_js } from './index'

// === Types ===

export interface Vite_Plugin_Options {
  readonly transform?: Transform_Options
  readonly tsconfig?: string
  readonly include?: RegExp
  readonly exclude?: RegExp
  readonly inspect_virtual_id?: string
  readonly inspect_files?: readonly string[]
}

export interface Inspected_Module {
  readonly file: string
  readonly original: string
  readonly transformed: string
  readonly stats: Transform_Stats
}

// === Plugin Factory ===

export function ungen_plugin(options: Vite_Plugin_Options = {}): Plugin {
  const include = options.include ?? /\.tsx?$/
  const exclude = options.exclude ?? /node_modules/
  const virtual_id = options.inspect_virtual_id ?? 'virtual:ungen-inspect'
  const resolved_virtual_id = `\0${virtual_id}`

  let root_dir = process.cwd()
  let program: ts.Program | undefined
  const overrides = new Map<string, string>()
  const inspected = new Map<string, Inspected_Module>()

  function build_program(): ts.Program {
    const config_path =
      options.tsconfig ??
      ts.findConfigFile(root_dir, ts.sys.fileExists, 'tsconfig.json') ??
      ts.findConfigFile(process.cwd(), ts.sys.fileExists, 'tsconfig.json')

    let root_names: string[] = []
    let compiler_options: ts.CompilerOptions = {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      strict: true,
      noEmit: false
    }

    if (config_path) {
      const read = ts.readConfigFile(config_path, ts.sys.readFile)
      if (!read.error) {
        const parsed = ts.parseJsonConfigFileContent(
          read.config,
          ts.sys,
          path.dirname(config_path)
        )
        root_names = parsed.fileNames
        compiler_options = {
          ...parsed.options,
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ESNext,
          noEmit: false,
          sourceMap: false,
          inlineSourceMap: false
        }
      }
    }

    for (const file of overrides.keys()) {
      if (!root_names.includes(file)) root_names.push(file)
    }

    const base_host = ts.createCompilerHost(compiler_options)
    const host: ts.CompilerHost = {
      ...base_host,
      fileExists: p => overrides.has(p) || base_host.fileExists(p),
      readFile: p => overrides.get(p) ?? base_host.readFile(p),
      getSourceFile: (p, lang, on_err, should_create) => {
        const content = overrides.get(p)
        return content !== undefined
          ? ts.createSourceFile(p, content, lang, true)
          : base_host.getSourceFile(p, lang, on_err, should_create)
      },
      writeFile: () => {}
    }

    program = ts.createProgram(root_names, compiler_options, host, program)
    return program
  }

  function run_file(file_path: string, code: string) {
    if (!program || overrides.get(file_path) !== code || !program.getSourceFile(file_path)) {
      overrides.set(file_path, code)
      build_program()
    }
    const sf = program?.getSourceFile(file_path)
    if (!sf || !program) return undefined
    const res = emit_file_js(program, sf, options.transform)
    const rel = path.relative(root_dir, file_path).replace(/\\/g, '/')
    inspected.set(rel, {
      file: rel,
      original: code,
      transformed: res.code,
      stats: res.stats
    })
    return res
  }

  return {
    name: 'ungen',
    enforce: 'pre',

    configResolved(config) {
      root_dir = config.root
    },

    resolveId(id) {
      return id === virtual_id ? resolved_virtual_id : null
    },

    load(id) {
      if (id !== resolved_virtual_id) return null
      for (const f_path of options.inspect_files ?? []) {
        const abs = path.resolve(root_dir, f_path)
        const rel = path.relative(root_dir, abs).replace(/\\/g, '/')
        if (!inspected.has(rel)) {
          const raw = ts.sys.readFile(abs)
          if (raw !== undefined) run_file(abs, raw)
        }
      }
      return `export const modules = ${JSON.stringify(Object.fromEntries(inspected))}\n`
    },

    handleHotUpdate(ctx) {
      overrides.delete(ctx.file)
      program = undefined
    },

    transform(code, id) {
      const file_path = id.split('?')[0]
      if (!include.test(file_path) || exclude.test(file_path)) return null
      const res = run_file(file_path, code)
      if (!res) return null
      const s = res.stats
      const total =
        s.generators_inlined +
        s.consumers_inlined +
        s.wrappers_inlined +
        s.spreads_lowered +
        s.array_loops_lowered
      return total > 0 ? { code: res.code, map: null } : null
    }
  }
}

export default ungen_plugin
