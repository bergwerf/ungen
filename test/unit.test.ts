// Unit Tests for Core Rewrite Rules
// =================================

import * as assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { run_both } from './harness'

describe('core generator inlining', () => {
  it('inlines single-yield generator into for...of', () => {
    const res = run_both(`
      function* range(n: number) {
        for (let i = 0; i < n; i++) yield i
      }
      export function run() {
        let sum = 0
        for (const x of range(10)) sum += x
        return sum
      }
    `)
    assert.equal(res.optimized, 45)
    assert.equal(res.stats.generators_inlined, 1)
    assert.doesNotMatch(res.optimized_js, /range\(10\)/)
  })

  it('inlines multi-yield generator with constant branch pruning', () => {
    const res = run_both(`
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
      export function run() {
        const open: [number, number][] = []
        for (const [a, b] of steps([1, 2, 3, 4], false)) open.push([a, b])
        const closed: [number, number][] = []
        for (const [a, b] of steps([1, 2, 3, 4], true)) closed.push([a, b])
        return { open, closed }
      }
    `)
    assert.equal(res.stats.generators_inlined, 2)
    const run_body = res.optimized_js.slice(res.optimized_js.indexOf('function run()'))
    assert.doesNotMatch(run_body, /steps\(/)
    assert.ok(res.stats.tuples_eliminated >= 2)
  })

  it('inlines yield* delegating to another generator', () => {
    const res = run_both(`
      function* up(n: number) {
        for (let i = 0; i < n; i++) yield i
      }
      function* doubled(n: number) {
        yield* up(n)
        yield* up(n)
      }
      export function run() {
        const out: number[] = []
        for (const x of doubled(4)) out.push(x)
        return out
      }
    `)
    assert.deepEqual(res.optimized, [0, 1, 2, 3, 0, 1, 2, 3])
    assert.equal(res.stats.generators_inlined, 3)
  })

  it('inlines 4-deep nested generator pipeline', () => {
    const res = run_both(`
      function* range(n: number) {
        for (let i = 0; i < n; i++) yield i
      }
      function* filter<T>(a: Iterable<T>, p: (x: T) => boolean) {
        for (const x of a) if (p(x)) yield x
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
        for (const v of take(map(filter(range(100), x => x % 2 === 1), x => x * x), 5)) {
          out.push(v)
        }
        return out
      }
    `)
    assert.deepEqual(res.optimized, [1, 9, 25, 49, 81])
    assert.equal(res.stats.generators_inlined, 4)
    assert.ok(res.stats.callbacks_inlined >= 2)
  })

  it('inlines consumers, wrappers, and spreads', () => {
    const res = run_both(`
      function* map<A, B>(a: Iterable<A>, f: (x: A) => B) {
        for (const x of a) yield f(x)
      }
      function* range(n: number) {
        for (let i = 0; i < n; i++) yield i
      }
      function reduce<A, B>(a: Iterable<A>, f: (acc: B, x: A) => B, init: B): B {
        for (const x of a) init = f(init, x)
        return init
      }
      function sum(a: Iterable<number>): number {
        return reduce(a, (x, y) => x + y, 0)
      }
      export function run() {
        const arr = [...map(range(6), x => x * 2)]
        const total = sum(map(arr, x => x + 1))
        return { arr, total }
      }
    `)
    assert.deepEqual(res.optimized, { arr: [0, 2, 4, 6, 8, 10], total: 36 })
    assert.ok(res.stats.spreads_lowered >= 1)
    assert.ok(res.stats.consumers_inlined >= 1)
    assert.ok(res.stats.generators_inlined >= 3)
  })

  it('inlines anonymous function* inside flat_map', () => {
    const res = run_both(`
      function* flat_map<A, B>(a: Iterable<A>, f: (x: A) => Iterable<B>) {
        for (const x of a) yield* f(x)
      }
      function reduce<A, B>(a: Iterable<A>, f: (acc: B, x: A) => B, init: B): B {
        for (const x of a) init = f(init, x)
        return init
      }
      export function run() {
        const items = [1, 2, 3, 4]
        return reduce(
          flat_map(items, function* (n) {
            yield n
            if (n % 2 === 0) yield n * 10
          }),
          (a, b) => a + b,
          0
        )
      }
    `)
    assert.equal(res.optimized, 1 + 2 + 20 + 3 + 4 + 40)
    assert.equal(res.stats.generators_inlined, 2)
    assert.doesNotMatch(res.optimized_js, /function\*\s*\(n\)/)
  })

  it('unrolls array literals inside concat', () => {
    const res = run_both(`
      function* concat<T>(a: Iterable<Iterable<T>>) {
        for (const x of a) yield* x
      }
      function* map<A, B>(a: Iterable<A>, f: (x: A) => B) {
        for (const x of a) yield f(x)
      }
      function* filter<T>(a: Iterable<T>, p: (x: T) => boolean) {
        for (const x of a) if (p(x)) yield x
      }
      export function run() {
        const xs = [1, 2, 3]
        const ys = [-1, 4, -2, 5]
        let total = 0
        for (const v of concat([map(xs, x => x * 10), filter(ys, y => y > 0)])) {
          total += v
        }
        return total
      }
    `)
    assert.equal(res.optimized, 69)
    assert.equal(res.stats.generators_inlined, 3)
  })

  it('lowers typed array for...of to indexed for loop', () => {
    const res = run_both(`
      export function run() {
        const xs: number[] = [3, 5, 7, 11]
        let sum = 0
        for (const x of xs) sum += x
        return sum
      }
    `)
    assert.equal(res.optimized, 26)
    assert.equal(res.stats.array_loops_lowered, 1)
    assert.doesNotMatch(res.optimized_js, /for \(const x of xs\)/)
  })
})

describe('disable directives', () => {
  it('respects // ungen-disable-next-line', () => {
    const res = run_both(`
      function* range(n: number) {
        for (let i = 0; i < n; i++) yield i
      }
      export function run() {
        let a = 0
        // ungen-disable-next-line
        for (const x of range(5)) a += x
        let b = 0
        for (const x of range(5)) b += x
        return [a, b]
      }
    `)
    assert.deepEqual(res.optimized, [10, 10])
    assert.equal(res.stats.generators_inlined, 1)
    assert.match(res.optimized_js, /for \(const x of range\(5\)\)/)
  })

  it('respects // ungen-disable ... // ungen-enable region', () => {
    const res = run_both(`
      function* range(n: number) {
        for (let i = 0; i < n; i++) yield i
      }
      export function run() {
        let a = 0
        let b = 0
        // ungen-disable
        for (const x of range(4)) a += x
        for (const x of range(3)) a += x
        // ungen-enable
        for (const x of range(5)) b += x
        return [a, b]
      }
    `)
    assert.deepEqual(res.optimized, [9, 10])
    assert.equal(res.stats.generators_inlined, 1)
  })

  it('respects // ungen-disable-file', () => {
    const res = run_both(`
      // ungen-disable-file
      function* range(n: number) {
        for (let i = 0; i < n; i++) yield i
      }
      export function run() {
        let s = 0
        for (const x of range(5)) s += x
        return s
      }
    `)
    assert.equal(res.optimized, 10)
    assert.equal(res.stats.generators_inlined, 0)
    assert.equal(res.stats.array_loops_lowered, 0)
  })

  it('refuses to inline a function marked with // ungen-disable-next-line at call sites', () => {
    const res = run_both(`
      function* range(n: number) {
        for (let i = 0; i < n; i++) yield i
      }
      function forall(a: Iterable<boolean>): boolean {
        for (const b of a) if (!b) return false
        return true
      }
      // ungen-disable-next-line
      function disabled_check(n: number): boolean {
        return forall(range(n))
      }
      export function run() {
        return disabled_check(3)
      }
    `)
    assert.equal(res.optimized, false)
    assert.equal(res.stats.wrappers_inlined, 0)
    assert.equal(res.stats.generators_inlined, 0)
    assert.match(res.optimized_js, /return disabled_check\(3\)/)
  })
})
