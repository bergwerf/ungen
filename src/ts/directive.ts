// Comment Directive Scanner (`// ungen-disable*`)
// ===============================================

import ts from 'typescript'

type Dir = 'file' | 'next' | 'off' | 'on'

export interface Directive_Tracker {
  readonly disabled_nodes: WeakSet<ts.Node>
  readonly scanned_files: WeakSet<ts.SourceFile>
}

export const create_directive_tracker = (sf: ts.SourceFile): Directive_Tracker => {
  const tracker: Directive_Tracker = {
    disabled_nodes: new WeakSet(),
    scanned_files: new WeakSet()
  }
  scan_file(sf, tracker)
  return tracker
}

export function has_disable_file(sf: ts.SourceFile): boolean {
  const first = sf.statements[0]
  const end = first ? first.getStart(sf) : sf.text.length
  const head = (ts.getLeadingCommentRanges(sf.text, 0) ?? []).filter(r => r.pos <= end)
  return (
    head.some(r => parse_dir(sf.text.slice(r.pos, r.end)) === 'file') ||
    (first ? node_dirs(first, sf).includes('file') : false)
  )
}

export function is_decl_disabled(
  tracker: Directive_Tracker,
  decl: ts.FunctionLikeDeclaration
): boolean {
  if (decl.pos < 0 || decl.end < 0 || !decl.parent) return false
  const sf = decl.getSourceFile()
  if (!sf) return false
  if (has_disable_file(sf)) return true
  if (!tracker.scanned_files.has(sf)) scan_file(sf, tracker)
  for (let c: ts.Node | undefined = decl; c && !ts.isSourceFile(c); c = c.parent) {
    if (tracker.disabled_nodes.has(c)) return true
  }
  return false
}

function scan_file(sf: ts.SourceFile, tracker: Directive_Tracker): void {
  tracker.scanned_files.add(sf)
  const walk_stmts = (stmts: readonly ts.Statement[]): void => {
    let off = false
    for (const stmt of stmts) {
      let next = false
      for (const d of node_dirs(stmt, sf)) {
        if (d === 'off') off = true
        else if (d === 'on') off = false
        else if (d === 'next') next = true
      }
      if (off || next) tracker.disabled_nodes.add(stmt)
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
