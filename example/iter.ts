// Iterable Utilities
// ==================

import type { Cmp } from './ord'

// === Types ===

export interface Min_Max<T> {
  min: number
  max: number
  argmin: T
  argmax: T
}

// === Coroutine Return ===

export function ret<T>(g: Generator<unknown, T>): T {
  let r
  do r = g.next()
  while (!r.done)
  return r.value
}

// === Generators ===

export function* concat<T>(a: Iterable<Iterable<T>>): Generator<T> {
  for (const x of a) {
    yield* x
  }
}

export function filter<T, S extends T>(
  a: Iterable<T>,
  p: (x: T) => x is S
): Generator<S>

export function filter<T>(
  a: Iterable<T>,
  p: (x: T) => boolean
): Generator<T>

export function* filter<T>(a: Iterable<T>, p: (x: T) => boolean) {
  for (const x of a) {
    if (p(x)) {
      yield x
    }
  }
}

export function* unique<T>(a: Iterable<T>): Generator<T> {
  const s = new Set<T>()
  for (const x of a) {
    if (!s.has(x)) {
      s.add(x)
      yield x
    }
  }
}

export function* indices(a: readonly unknown[]): Generator<number> {
  for (let i = 0; i < a.length; i++) {
    yield i
  }
}

export function* range(
  count_or_start: number,
  stop?: number,
  step?: number
): Generator<number> {
  const start = stop !== undefined ? count_or_start : 0
  const end = stop ?? count_or_start
  const delta = step ?? 1
  for (let i = start; i < end; i += delta) {
    yield i
  }
}

export function* enumerate<T>(a: Iterable<T>): Generator<[number, T]> {
  let i = 0
  for (const x of a) {
    yield [i++, x]
  }
}

export function* zip<A, B>(a: Iterable<A>, b: Iterable<B>): Generator<[A, B]> {
  const i = a[Symbol.iterator]()
  const j = b[Symbol.iterator]()
  while (true) {
    const x = i.next()
    const y = j.next()
    if (x.done || y.done) {
      break
    }
    yield [x.value, y.value]
  }
}

export function* map<A, B>(a: Iterable<A>, f: (x: A) => B): Generator<B> {
  for (const x of a) {
    yield f(x)
  }
}

export function* flat_map<A, B>(
  a: Iterable<A>,
  f: (x: A) => Iterable<B>
): Generator<B> {
  for (const x of a) {
    yield* f(x)
  }
}

export function* take<T>(a: Iterable<T>, n: number): Generator<T> {
  if (n <= 0) return
  let i = 0
  for (const x of a) {
    yield x
    if (++i >= n) return
  }
}

export function* take_while<T>(
  a: Iterable<T>,
  p: (x: T) => boolean
): Generator<T> {
  for (const x of a) {
    if (!p(x)) return
    yield x
  }
}

export function* skip<T>(a: Iterable<T>, n: number): Generator<T> {
  let i = 0
  for (const x of a) {
    if (i < n) {
      i++
      continue
    }
    yield x
  }
}

export function* scan<A, B>(
  b: B,
  a: Iterable<A>,
  f: (y: B, x: A) => B
): Generator<B> {
  yield b
  for (const x of a) {
    b = f(b, x)
    yield b
  }
}

export function* scancat<A, B>(
  b: B,
  a: Iterable<A>,
  f: (y: B, x: A) => Iterable<B>
): Generator<B> {
  yield b
  for (const x of a) {
    for (b of f(b, x)) {
      yield b
    }
  }
}

export function* steps<T>(a: Iterable<T>, closed = false): Generator<[T, T]> {
  let has_first = false
  let first!: T
  let prev!: T
  for (const y of a) {
    if (has_first) {
      yield [prev, y]
    } else {
      first = y
      has_first = true
    }
    prev = y
  }
  if (closed && has_first) {
    yield [prev, first]
  }
}

export function cycle<T>(a: Iterable<T>): Generator<[T, T]> {
  return steps(a, true)
}

// === Reductions ===

export function first<T>(a: Iterable<T>): T | undefined {
  for (const x of a) {
    return x
  }
}

export function first_where<T>(
  a: Iterable<T>,
  p: (x: T) => boolean
): T | undefined {
  for (const x of a) {
    if (p(x)) {
      return x
    }
  }
}

export function count<T>(a: Iterable<T>): number {
  let i = 0
  for (const _ of a) {
    i++
  }
  return i
}

export function count_ge<T>(a: Iterable<T>, n: number): boolean {
  if (n <= 0) return true
  let i = 0
  for (const _ of a) {
    if (++i === n) return true
  }
  return false
}

export function exists(a: Iterable<boolean>): boolean {
  for (const b of a) {
    if (b) {
      return true
    }
  }
  return false
}

export function forall(a: Iterable<boolean>): boolean {
  for (const b of a) {
    if (!b) {
      return false
    }
  }
  return true
}

export function reduce<A, B>(
  a: Iterable<A>,
  f: (previous: B, current: A) => B,
  y: B
): B {
  for (const x of a) {
    y = f(y, x)
  }
  return y
}

export function sum(a: Iterable<number>): number {
  return reduce(a, (x, y) => x + y, 0)
}

export function product(a: Iterable<number>): number {
  return reduce(a, (x, y) => x * y, 1)
}

export function mean(a: Iterable<number>): number {
  let total = 0
  let n = 0
  for (const x of a) {
    total += x
    n++
  }
  return total / n
}

export function minmax<T>(
  a: Iterable<T>,
  f: (x: T) => number
): Min_Max<T> | undefined {
  let has_first = false
  let argmin!: T
  let argmax!: T
  let min = 0
  let max = 0
  for (const x of a) {
    const y = f(x)
    if (!has_first) {
      argmin = x
      argmax = x
      min = y
      max = y
      has_first = true
    } else if (y < min) {
      argmin = x
      min = y
    } else if (y > max) {
      argmax = x
      max = y
    }
  }
  if (has_first) {
    return { min, max, argmin, argmax }
  }
}

export const argmin = <T>(a: Iterable<T>, f: (x: T) => number) =>
  minmax(a, f)?.argmin

export const argmax = <T>(a: Iterable<T>, f: (x: T) => number) =>
  minmax(a, f)?.argmax

export function minimum<T>(a: Iterable<T>, cmp: Cmp<T>): T | undefined {
  let has_first = false
  let min!: T
  for (const x of a) {
    if (!has_first) {
      min = x
      has_first = true
    } else if (cmp(x, min) < 0) {
      min = x
    }
  }
  if (has_first) {
    return min
  }
}

// === Grouping ===

export function eq_classes<T>(
  a: Iterable<T>,
  eq: (x: T, y: T) => boolean
): T[][] {
  const groups: T[][] = []
  iter: for (const x of a) {
    for (const group of groups) {
      if (eq(x, group[0])) {
        group.push(x)
        continue iter
      }
    }
    groups.push([x])
  }
  return groups
}
