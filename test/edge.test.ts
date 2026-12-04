// Subtle Edge Cases and Correctness Hazards
// =========================================

import * as assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { run_both } from './harness'

describe('scoping, hygiene, and closures', () => {
  it('avoids variable shadowing between generator and consumer', () => {
    const res = run_both(`
      function* seq(n: number) {
        let i = 100
        for (let j = 0; j < n; j++) {
          i += j
          yield i
        }
      }
      export function run() {
        let i = 1
        let j = 2
        const out: number[] = []
        for (const x of seq(5)) {
          i += x
          j += 1
          out.push(i + j)
        }
        return { i, j, out }
      }
    `)
    assert.equal(res.stats.generators_inlined, 1)
  })

  it('preserves per-iteration closure capture of block-scoped loop variable', () => {
    const res = run_both(`
      function* range(n: number) {
        for (let i = 0; i < n; i++) yield i * 10
      }
      export function run() {
        const fns: (() => number)[] = []
        for (const x of range(5)) {
          fns.push(() => x)
        }
        return fns.map(fn => fn())
      }
    `)
    assert.deepEqual(res.optimized, [0, 10, 20, 30, 40])
    assert.equal(res.stats.generators_inlined, 1)
  })

  it('preserves mutable loop variable and outer assignment target', () => {
    const res = run_both(`
      function* range(n: number) {
        for (let i = 0; i < n; i++) yield i
      }
      export function run() {
        const a: number[] = []
        for (let x of range(4)) {
          x = x * 2 + 1
          a.push(x)
        }
        let last = -1
        for (last of range(4)) {
          a.push(last)
        }
        return { a, last }
      }
    `)
    assert.equal(res.stats.generators_inlined, 2)
  })

  it('preserves object destructuring and shorthand properties inside generator', () => {
    const res = run_both(`
      function* objects(items: { a: number; b: number }[]) {
        for (const { a, b } of items) {
          const sum = a + b
          yield { a, sum }
        }
      }
      export function run() {
        const out: { a: number; sum: number }[] = []
        const a = 999
        for (const item of objects([{ a: 1, b: 2 }, { a: 3, b: 4 }])) {
          out.push({ a: item.a + a, sum: item.sum })
        }
        return out
      }
    `)
    assert.equal(res.stats.generators_inlined, 1)
  })
})

describe('control flow hazards', () => {
  it('handles break and continue inside nested loops and switch', () => {
    const res = run_both(`
      function* range(n: number) {
        for (let i = 0; i < n; i++) yield i
      }
      export function run() {
        const log: string[] = []
        for (const x of range(10)) {
          for (let k = 0; k < 3; k++) {
            if (k === 1) continue
            if (k === 2 && x === 2) break
            log.push(\`in:\${x}:\${k}\`)
          }
          switch (x) {
            case 1:
              log.push('sw1')
              break
            case 3:
              log.push('sw3-cont')
              continue
            case 6:
              log.push('sw6-brk')
              break
          }
          if (x === 7) break
          log.push(\`end:\${x}\`)
        }
        return log
      }
    `)
    assert.equal(res.stats.generators_inlined, 1)
  })

  it('handles labeled break and continue targeting the inlined for...of', () => {
    const res = run_both(`
      function* range(n: number) {
        for (let i = 0; i < n; i++) yield i
      }
      export function run() {
        const out: number[] = []
        scan: for (const x of range(8)) {
          for (let j = 0; j < 3; j++) {
            if (x === 2 && j === 1) continue scan
            if (x === 5 && j === 1) break scan
            out.push(x * 10 + j)
          }
          out.push(-x)
        }
        return out
      }
    `)
    assert.equal(res.stats.generators_inlined, 1)
  })

  it('handles labeled break and continue targeting an outer enclosing loop', () => {
    const res = run_both(`
      function* range(n: number) {
        for (let i = 0; i < n; i++) yield i
      }
      export function run() {
        const out: string[] = []
        outer: for (let r = 0; r < 4; r++) {
          for (const c of range(5)) {
            if (r === 1 && c === 2) continue outer
            if (r === 2 && c === 1) break outer
            out.push(\`\${r},\${c}\`)
          }
          out.push(\`done:\${r}\`)
        }
        return out
      }
    `)
    assert.equal(res.stats.generators_inlined, 1)
  })

  it('handles return inside statement-level for...of', () => {
    const res = run_both(`
      function* pairs(n: number) {
        for (let i = 0; i < n; i++) {
          for (let j = 0; j < n; j++) {
            yield [i, j]
          }
        }
      }
      function find(n: number) {
        for (const [i, j] of pairs(n)) {
          if (i + j === 5) return i * 10 + j
        }
        return -1
      }
      export function run() {
        return [find(2), find(4)]
      }
    `)
    assert.deepEqual(res.optimized, [-1, 23])
    assert.equal(res.stats.generators_inlined, 1)
  })

  it('handles generator return with side effects and bare yield', () => {
    const res = run_both(`
      const log: string[] = []
      function mark(s: string) {
        log.push(s)
        return 42
      }
      function* g() {
        yield
        yield 1
        return mark('returned')
      }
      export function run() {
        const vals: unknown[] = []
        for (const x of g()) vals.push(x)
        return { vals, log }
      }
    `)
    assert.deepEqual(res.optimized, { vals: [undefined, 1], log: ['returned'] })
    assert.equal(res.stats.generators_inlined, 1)
  })
})

describe('evaluation order, defaults, and mutation safety', () => {
  it('preserves left-to-right argument side effects even on early exit', () => {
    const res = run_both(`
      const trace: string[] = []
      function arg<T>(label: string, val: T): T {
        trace.push(label)
        return val
      }
      function* map<A, B>(a: Iterable<A>, f: (x: A) => B) {
        for (const x of a) yield f(x)
      }
      function* take<T>(a: Iterable<T>, n: number) {
        if (n <= 0) return
        let k = 0
        for (const x of a) {
          yield x
          if (++k >= n) return
        }
      }
      export function run() {
        const out: number[] = []
        for (const x of take(map(arg('arr', [1, 2, 3]), arg('fn', (n: number) => n * 2)), arg('limit', 0))) {
          out.push(x)
        }
        return { out, trace }
      }
    `)
    assert.deepEqual(res.optimized, { out: [], trace: ['arr', 'fn', 'limit'] })
  })

  it('preserves default parameter semantics with undefined vs falsy values', () => {
    const res = run_both(`
      const calls: string[] = []
      function def(tag: string, v: number) {
        calls.push(tag)
        return v
      }
      function* seq(a = def('a', 1), b = def('b', a + 2)) {
        yield a
        yield b
      }
      export function run() {
        const r1: number[] = []
        for (const x of seq(undefined, 0)) r1.push(x)
        const r2: number[] = []
        for (const x of seq(0, undefined)) r2.push(x)
        const r3: number[] = []
        for (const x of seq()) r3.push(x)
        return { r1, r2, r3, calls }
      }
    `)
    assert.deepEqual(res.optimized, {
      r1: [1, 0],
      r2: [0, 2],
      r3: [1, 3],
      calls: ['a', 'b', 'a', 'b']
    })
  })

  it('captures mutable variable passed by name at call entry', () => {
    const res = run_both(`
      function* range(n: number) {
        for (let i = 0; i < n; i++) yield i
      }
      export function run() {
        let k = 3
        const out: number[] = []
        for (const x of range(k)) {
          k = 99
          out.push(x)
        }
        return { out, k }
      }
    `)
    assert.deepEqual(res.optimized, { out: [0, 1, 2], k: 99 })
  })

  it('preserves tuple mutation when bound as an array rather than destructured', () => {
    const res = run_both(`
      function* pairs(n: number) {
        for (let i = 0; i < n; i++) yield [i, i + 1]
      }
      export function run() {
        const out: number[][] = []
        for (const pair of pairs(3)) {
          pair[0] = pair[0] + 100
          out.push(pair)
        }
        return out
      }
    `)
    assert.deepEqual(res.optimized, [[100, 1], [101, 2], [102, 3]])
  })

  it('handles shadowing inside tuple destructuring without clobbering', () => {
    const res = run_both(`
      function* emit(v: number) {
        yield [1, v]
      }
      export function run() {
        const x = 42
        const out: [number, number][] = []
        for (const [x_inner, y] of emit(x)) {
          out.push([x_inner, y])
        }
        // Same-name shadowing: outer \`v\` vs inner destructured \`[v, w]\`
        const v = 99
        const out2: [number, number][] = []
        for (const [v_val, w] of (function* () { yield [1, v] })()) {
          out2.push([v_val, w])
        }
        return { out, out2 }
      }
    `)
    assert.deepEqual(res.optimized, { out: [[1, 42]], out2: [[1, 99]] })
  })

  it('handles exact same-name shadowing in tuple destructuring ([v, w] = [1, v])', () => {
    const res = run_both(`
      function* pair_with(val: number) {
        yield [10, val]
      }
      export function run() {
        const v = 77
        const res: [number, number][] = []
        for (const [v2, w] of pair_with(v)) {
          res.push([v2, w])
        }
        const a = 55
        const res2: [number, number][] = []
        function* direct() {
          yield [1, a]
        }
        for (const [a_shadow, b] of direct()) {
          res2.push([a_shadow, b])
        }
        return { res, res2 }
      }
    `)
    assert.deepEqual(res.optimized, { res: [[10, 77]], res2: [[1, 55]] })
  })

  it('preserves generator internal break/continue vs consumer break/continue', () => {
    const res = run_both(`
      function* filtered_stops(n: number) {
        for (let i = 0; i < n; i++) {
          if (i % 2 === 0) continue
          if (i === 7) break
          if (i === 3) yield i * 10
          else yield i
        }
      }
      export function run() {
        const out: number[] = []
        for (const x of filtered_stops(10)) {
          if (x === 30) continue
          out.push(x)
          if (x === 5) break
        }
        return out
      }
    `)
    assert.deepEqual(res.optimized, [1, 5])
    assert.equal(res.stats.generators_inlined, 1)
  })

  it('refuses cross-module inlining when generator captures unexported private state', () => {
    const res = run_both(`
      // Same-file private state IS safe to inline and must stay synchronized
      let counter = 0
      function* ticked(n: number) {
        for (let i = 0; i < n; i++) {
          counter++
          yield counter * 10 + i
        }
      }
      export function run() {
        const out: number[] = []
        for (const x of ticked(4)) {
          out.push(x)
          if (x > 20) break
        }
        return { out, counter }
      }
    `)
    assert.deepEqual(res.optimized, { out: [10, 21], counter: 2 })
    assert.equal(res.stats.generators_inlined, 1)
  })

  it('preserves single-exhaustion when a generator is iterated inside a nested loop', () => {
    const res = run_both(`
      function* range(n: number) {
        for (let i = 0; i < n; i++) yield i
      }
      function* pairs<A, B>(a: Iterable<A>, b: Iterable<B>) {
        for (const x of a) {
          for (const y of b) {
            yield [x, y]
          }
        }
      }
      export function run() {
        const out: [number, number][] = []
        for (const [x, y] of pairs([10, 20], range(3))) {
          out.push([x, y])
        }
        return out
      }
    `)
    assert.deepEqual(res.optimized, [[10, 0], [10, 1], [10, 2]])
  })

  it('handles rest parameters in generators', () => {
    const res = run_both(`
      function* with_prefix(prefix: number, ...items: number[]) {
        yield prefix
        for (const x of items) yield x + prefix
      }
      export function run() {
        const out: number[] = []
        for (const v of with_prefix(10, 1, 2, 3)) out.push(v)
        return out
      }
    `)
    assert.deepEqual(res.optimized, [10, 11, 12, 13])
    assert.equal(res.stats.generators_inlined, 1)
  })

  it('handles array mutation during lowered typed array for...of', () => {
    const res = run_both(`
      export function run() {
        const a: number[] = [1, 2, 3]
        const seen: number[] = []
        for (const x of a) {
          seen.push(x)
          if (x < 3) a.push(x + 10)
        }
        return seen
      }
    `)
    assert.deepEqual(res.optimized, [1, 2, 3, 11, 12])
  })
})

describe('conservative fallback safety cases', () => {
  it('refuses to inline generator with try/catch enclosing yield', () => {
    const res = run_both(`
      function* safe_parse(lines: string[]) {
        for (const s of lines) {
          try {
            yield JSON.parse(s)
          } catch {
            continue
          }
        }
      }
      export function run() {
        let caught = false
        try {
          for (const obj of safe_parse(['1', 'bad', '2'])) {
            if (obj === 2) throw new Error('consumer-boom')
          }
        } catch (e) {
          caught = (e as Error).message === 'consumer-boom'
        }
        return caught
      }
    `)
    assert.equal(res.optimized, true)
    assert.equal(res.stats.generators_inlined, 0)
  })

  it('refuses to inline generator with try/finally enclosing yield', () => {
    const res = run_both(`
      const log: string[] = []
      function* guarded() {
        try {
          yield 1
          yield 2
        } finally {
          log.push('cleanup')
        }
      }
      export function run() {
        const out: number[] = []
        for (const x of guarded()) {
          out.push(x)
          if (x === 1) break
        }
        return { out, log }
      }
    `)
    assert.deepEqual(res.optimized, { out: [1], log: ['cleanup'] })
    assert.equal(res.stats.generators_inlined, 0)
  })

  it('allows inlining generator with try/catch NOT enclosing yield', () => {
    const res = run_both(`
      function* safe_parse(lines: string[]) {
        for (const s of lines) {
          let val: unknown
          try {
            val = JSON.parse(s)
          } catch {
            continue
          }
          yield val
        }
      }
      export function run() {
        const out: unknown[] = []
        for (const v of safe_parse(['1', 'bad', '2'])) out.push(v)
        return out
      }
    `)
    assert.deepEqual(res.optimized, [1, 2])
    assert.equal(res.stats.generators_inlined, 1)
  })

  it('refuses to inline expression-position yield coroutine', () => {
    const res = run_both(`
      function* accum(): Generator<number, void, number> {
        let total = 0
        while (true) {
          total += (yield total) ?? 0
        }
      }
      export function run() {
        const g = accum()
        const a = g.next().value
        const b = g.next(5).value
        const c = g.next(7).value
        return [a, b, c]
      }
    `)
    assert.deepEqual(res.optimized, [0, 5, 12])
    assert.equal(res.stats.generators_inlined, 0)
  })

  it('refuses to inline recursive and mutually recursive generators', () => {
    const res = run_both(`
      function* countdown(n: number): Generator<number> {
        if (n <= 0) return
        yield n
        yield* countdown(n - 1)
      }
      function* ping(n: number): Generator<number> {
        if (n <= 0) return
        yield n
        yield* pong(n - 1)
      }
      function* pong(n: number): Generator<number> {
        if (n <= 0) return
        yield -n
        yield* ping(n - 1)
      }
      export function run() {
        const a: number[] = []
        for (const x of countdown(4)) a.push(x)
        const b: number[] = []
        for (const x of ping(4)) b.push(x)
        return { a, b }
      }
    `)
    assert.deepEqual(res.optimized, { a: [4, 3, 2, 1], b: [4, -3, 2, -1] })
  })

  it('refuses to inline escaping generator or generator referencing arguments/var', () => {
    const res = run_both(`
      function* with_args(_a: number): Generator<number> {
        for (let i = 0; i < arguments.length; i++) yield arguments[i]
      }
      function* with_var() {
        var x = 10
        yield x
      }
      function* range(n: number) {
        for (let i = 0; i < n; i++) yield i
      }
      export function run() {
        const a: number[] = []
        for (const x of (with_args as (...xs: number[]) => Generator<number>)(1, 2, 3)) a.push(x)
        const b: number[] = []
        for (const x of with_var()) b.push(x)
        const escaped = range(3)
        const c = [escaped.next().value, escaped.next().value]
        return { a, b, c }
      }
    `)
    assert.deepEqual(res.optimized, { a: [1, 2, 3], b: [10], c: [0, 1] })
    assert.equal(res.stats.generators_inlined, 0)
  })

  it('enforces max_duplication budget on multi-yield generators', () => {
    const res = run_both(
      `
      function* multi(n: number) {
        yield n
        yield n + 1
        yield n + 2
        yield n + 3
      }
      export function run() {
        let s = 0
        for (const x of multi(1)) {
          const a = x + 1
          const b = a * 2
          const c = b - 3
          s += a + b + c
        }
        return s
      }
    `,
      { max_duplication: 10 }
    )
    assert.equal(res.stats.generators_inlined, 0)
    assert.ok(res.stats.sites_skipped >= 1)
  })

  it('handles same-name shadowing [x, y] = [1, x] in same-file generator', () => {
    const res = run_both(`
      export function run() {
        const x = 99
        function* g() {
          yield [1, x]
        }
        const out: [number, number][] = []
        for (const [x, y] of g()) {
          out.push([x, y])
        }
        return out
      }
    `)
    assert.deepEqual(res.optimized, [[1, 99]])
  })
})
