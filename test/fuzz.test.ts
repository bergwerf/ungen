// Seeded Differential Fuzzer
// ==========================

import * as assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { run_both } from './harness'

// === Deterministic PRNG (Mulberry32) ===

class Rng {
  private state: number

  constructor(seed: number) {
    this.state = seed >>> 0
  }

  next(): number {
    let t = (this.state += 0x6d2b79f5)
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }

  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1))
  }

  pick<T>(items: readonly T[]): T {
    return items[this.int(0, items.length - 1)]
  }

  bool(p = 0.5): boolean {
    return this.next() < p
  }
}

// === Shared Generator Prelude for Fuzzed Programs ===

const prelude = `
function* range(start: number, stop?: number, step?: number): Generator<number> {
  const s = stop !== undefined ? start : 0
  const e = stop ?? start
  const d = step ?? 1
  for (let i = s; i < e; i += d) yield i
}
function* map<A, B>(a: Iterable<A>, f: (x: A) => B): Generator<B> {
  for (const x of a) yield f(x)
}
function* filter<T>(a: Iterable<T>, p: (x: T) => boolean): Generator<T> {
  for (const x of a) if (p(x)) yield x
}
function* take<T>(a: Iterable<T>, n: number): Generator<T> {
  if (n <= 0) return
  let i = 0
  for (const x of a) {
    yield x
    if (++i >= n) return
  }
}
function* skip<T>(a: Iterable<T>, n: number): Generator<T> {
  let i = 0
  for (const x of a) {
    if (i < n) { i++; continue }
    yield x
  }
}
function* take_while<T>(a: Iterable<T>, p: (x: T) => boolean): Generator<T> {
  for (const x of a) {
    if (!p(x)) return
    yield x
  }
}
function* flat_map<A, B>(a: Iterable<A>, f: (x: A) => Iterable<B>): Generator<B> {
  for (const x of a) yield* f(x)
}
function* concat<T>(a: Iterable<Iterable<T>>): Generator<T> {
  for (const x of a) yield* x
}
function* steps<T>(a: Iterable<T>, closed = false): Generator<[T, T]> {
  let has_first = false
  let first!: T, prev!: T
  for (const y of a) {
    if (has_first) yield [prev, y]
    else { first = y; has_first = true }
    prev = y
  }
  if (closed && has_first) yield [prev, first]
}
function cycle<T>(a: Iterable<T>) {
  return steps(a, true)
}
function* enumerate<T>(a: Iterable<T>): Generator<[number, T]> {
  let i = 0
  for (const x of a) yield [i++, x]
}
function* scan<A, B>(b: B, a: Iterable<A>, f: (y: B, x: A) => B): Generator<B> {
  yield b
  for (const x of a) {
    b = f(b, x)
    yield b
  }
}
function* zip<A, B>(a: Iterable<A>, b: Iterable<B>): Generator<[A, B]> {
  const i = a[Symbol.iterator]()
  const j = b[Symbol.iterator]()
  while (true) {
    const x = i.next()
    const y = j.next()
    if (x.done || y.done) break
    yield [x.value, y.value]
  }
}
function* choose2_while<A>(a: readonly A[], p: (x: A, y: A) => boolean): Generator<[A, A]> {
  for (let i = 0; i < a.length; i++) {
    for (let j = i + 1; j < a.length && p(a[i], a[j]); j++) {
      yield [a[i], a[j]]
    }
  }
}
function* multi_yield(n: number): Generator<number> {
  if (n <= 0) return
  yield n * 2
  for (let i = 0; i < n; i++) {
    if (i === 2) continue
    yield i + 1
  }
  yield -n
}
function reduce<A, B>(a: Iterable<A>, f: (acc: B, x: A) => B, y: B): B {
  for (const x of a) y = f(y, x)
  return y
}
function sum(a: Iterable<number>): number {
  return reduce(a, (x, y) => x + y, 0)
}
function forall(a: Iterable<boolean>): boolean {
  for (const b of a) if (!b) return false
  return true
}
function exists(a: Iterable<boolean>): boolean {
  for (const b of a) if (b) return true
  return false
}
function first_where<T>(a: Iterable<T>, p: (x: T) => boolean): T | undefined {
  for (const x of a) if (p(x)) return x
}
function count_ge<T>(a: Iterable<T>, n: number): boolean {
  if (n <= 0) return true
  let i = 0
  for (const _ of a) if (++i === n) return true
  return false
}
`

// === Random Program Generator ===

function gen_source_expr(rng: Rng, tag: string): string {
  const kind = rng.int(0, 5)
  const use_trace = rng.bool(0.35)
  const wrap = (e: string) => (use_trace ? `tr('${tag}', ${e})` : e)

  switch (kind) {
    case 0: {
      const n = rng.int(0, 9)
      return `range(${wrap(String(n))})`
    }
    case 1: {
      const s = rng.int(0, 4)
      const e = s + rng.int(0, 7)
      const step = rng.int(1, 3)
      return `range(${wrap(String(s))}, ${e}, ${step})`
    }
    case 2: {
      const len = rng.int(0, 7)
      const items = Array.from({ length: len }, () => rng.int(-5, 10))
      return wrap(`[${items.join(', ')}]`)
    }
    case 3:
      return `multi_yield(${wrap(String(rng.int(0, 5)))})`
    case 4: {
      const len = rng.int(0, 6)
      const items = Array.from({ length: len }, (_, i) => i * 2)
      const diff = rng.int(1, 6)
      return `map(choose2_while(${wrap(`[${items.join(', ')}]`)}, (u, w) => w - u <= ${diff}), ([u, w]) => u + w)`
    }
    default: {
      const a = rng.int(0, 5)
      const b = rng.int(0, 5)
      return `map(zip(range(${a}), range(${b})), ([u, w]) => u * 3 + w)`
    }
  }
}

function gen_pipeline_expr(rng: Rng, depth: number, id_prefix: string): string {
  let expr = gen_source_expr(rng, `${id_prefix}_s`)

  for (let d = 0; d < depth; d++) {
    const stage = rng.int(0, 9)
    const v = rng.pick(['x', 'i', 'y', 'n'])
    switch (stage) {
      case 0: {
        const k = rng.int(-3, 5)
        const c = rng.int(-4, 4)
        expr = `map(${expr}, ${v} => ${v} * ${k} + ${c})`
        break
      }
      case 1: {
        const mod = rng.int(2, 4)
        const rem = rng.int(0, mod - 1)
        expr = `filter(${expr}, ${v} => ((${v} % ${mod}) + ${mod}) % ${mod} === ${rem})`
        break
      }
      case 2:
        expr = `take(${expr}, ${rng.int(0, 6)})`
        break
      case 3:
        expr = `skip(${expr}, ${rng.int(0, 4)})`
        break
      case 4: {
        const bound = rng.int(0, 12)
        expr = `take_while(${expr}, ${v} => ${v} < ${bound})`
        break
      }
      case 5: {
        const closed = rng.bool()
        const step_call = closed ? `cycle(${expr})` : `steps(${expr}, false)`
        expr = `map(${step_call}, ([a, b]) => a * 2 - b)`
        break
      }
      case 6:
        expr = `map(enumerate(${expr}), ([idx, val]) => idx + val)`
        break
      case 7:
        expr = `scan(${rng.int(0, 5)}, ${expr}, (acc, ${v}) => acc + ${v})`
        break
      case 8: {
        if (rng.bool()) {
          expr = `flat_map(${expr}, function* (${v}) { yield ${v}; if (${v} % 2 === 0) yield ${v} + 1 })`
        } else {
          expr = `flat_map(${expr}, ${v} => [${v}, -${v}])`
        }
        break
      }
      default: {
        const other = gen_source_expr(rng, `${id_prefix}_c${d}`)
        expr = `concat([${expr}, ${other}])`
        break
      }
    }
  }

  return expr
}

function gen_fuzzed_program(seed: number): string {
  const rng = new Rng(seed)
  const depth = rng.int(1, 3)
  const pipeline = gen_pipeline_expr(rng, depth, `p${seed}`)
  const consumer_kind = rng.int(0, 7)

  const helper = `
    const trace: string[] = []
    function tr<T>(label: string, v: T): T {
      trace.push(label)
      return v
    }
  `

  let body = ''
  switch (consumer_kind) {
    case 0: {
      // Loop with break, continue, inner loop, switch, and closures
      const brk = rng.int(3, 12)
      const cont = rng.int(0, 4)
      body = `
        const out: number[] = []
        const fns: (() => number)[] = []
        let i = 0
        for (const x of ${pipeline}) {
          i++
          if (x === ${cont}) continue
          switch (x % 3) {
            case 0: out.push(x + 100); break
            case 1: continue
          }
          for (let k = 0; k < 2; k++) {
            if (k === 1 && x < 0) break
            out.push(x + k)
          }
          fns.push(() => x)
          if (i >= ${brk}) break
        }
        return { out, captured: fns.map(f => f()), i, trace }
      `
      break
    }
    case 1: {
      // Labeled for...of + outer loop with labeled jumps
      const stop_val = rng.int(1, 8)
      body = `
        const out: number[] = []
        outer: for (let r = 0; r < 3; r++) {
          inner: for (const x of ${pipeline}) {
            for (let j = 0; j < 2; j++) {
              if (x === ${stop_val} && j === 0) continue inner
              if (x === ${stop_val + 1} && j === 1) break inner
              if (r === 1 && x < 0) continue outer
              if (r === 2 && out.length > 10) break outer
              out.push(r * 100 + x * 10 + j)
            }
          }
        }
        return { out, trace }
      `
      break
    }
    case 2: {
      // Single-use local const chain -> sum
      body = `
        const p1 = ${pipeline}
        const p2 = map(p1, x => x + 1)
        const total = sum(p2)
        return { total, trace }
      `
      break
    }
    case 3: {
      // Reductions: forall, exists, first_where, count_ge
      const thresh = rng.int(-2, 6)
      const p_a = gen_pipeline_expr(rng, rng.int(1, 2), `a${seed}`)
      const p_b = gen_pipeline_expr(rng, rng.int(1, 2), `b${seed}`)
      body = `
        const r1 = forall(map(${pipeline}, x => x > ${thresh}))
        const r2 = exists(map(${p_a}, x => x === ${thresh}))
        const r3 = first_where(${p_b}, x => x > ${thresh})
        const r4 = count_ge(${gen_source_expr(rng, `g${seed}`)}, ${rng.int(0, 4)})
        return { r1, r2, r3, r4, trace }
      `
      break
    }
    case 4: {
      // Spread into array + typed array for...of
      body = `
        const arr = [...${pipeline}]
        let acc = 0
        for (const x of arr) acc += x * 2
        return { arr, acc, trace }
      `
      break
    }
    case 5: {
      // Early return from helper function inside for...of
      const target = rng.int(-3, 8)
      body = `
        function search() {
          for (const x of ${pipeline}) {
            if (x > ${target}) return x * 3
          }
          return -999
        }
        return { found: search(), trace }
      `
      break
    }
    case 6: {
      // Conditional consumer throw (verifies identical exception propagation)
      const boom = rng.int(0, 6)
      body = `
        const out: number[] = []
        let err = ''
        try {
          for (const x of ${pipeline}) {
            if (x === ${boom}) throw new Error('hit:' + x)
            out.push(x)
          }
        } catch (e) {
          err = (e as Error).message
        }
        return { out, err, trace }
      `
      break
    }
    default: {
      // Mutable loop var + outer assignment target
      body = `
        const out: number[] = []
        let last = -1
        for (let x of ${pipeline}) {
          x += 5
          out.push(x)
        }
        for (last of ${gen_pipeline_expr(rng, 1, `m${seed}`)}) {
          out.push(last)
        }
        return { out, last, trace }
      `
      break
    }
  }

  return `${prelude}\nexport function run() {\n${helper}\n${body}\n}\n`
}

// === Fuzz Test Execution ===

describe('differential fuzzer (120 seeded randomized programs)', () => {
  const total_cases = 120
  const batch_size = 20

  for (let b = 0; b < total_cases; b += batch_size) {
    const start = b + 1
    const end = Math.min(b + batch_size, total_cases)
    it(`seeds ${start}..${end} match baseline identically`, () => {
      let total_inlined = 0
      for (let seed = start; seed <= end; seed++) {
        const code = gen_fuzzed_program(seed)
        const res = run_both(code)
        total_inlined += res.stats.generators_inlined
      }
      assert.ok(total_inlined > 0, `Expected generators inlined in seeds ${start}..${end}`)
    })
  }
})
