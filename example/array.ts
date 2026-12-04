// Array Utilities
// ===============

import * as ord from './ord'

// === Basic ===

export function gen<T>(n: number, f: (i: number) => T): T[] {
  const a = new Array<T>(n)
  for (let i = 0; i < n; i++) {
    a[i] = f(i)
  }
  return a
}

export function median(a: number[]): number | undefined {
  if (a.length > 0) {
    a.sort(ord.num)
    return a[a.length >> 1]
  }
}

// === Filtering and Grouping ===

export function* unique<T>(
  a: T[],
  cmp: ord.Cmp<T> = ord.builtin
): Generator<T> {
  if (a.length > 0) {
    a.sort(cmp)
    yield a[0]
    for (let i = 0, j = 1; j < a.length; j++) {
      if (cmp(a[i], a[j]) !== 0) {
        yield a[i = j]
      }
    }
  }
}

export function group_by<T, K>(a: readonly T[], f: (x: T) => K): Map<K, T[]> {
  const m = new Map<K, T[]>()
  for (const x of a) {
    const k = f(x)
    const v = m.get(k)
    v ? v.push(x) : m.set(k, [x])
  }
  return m
}

export function bipartition<A, B>(
  ab: Iterable<A | B>,
  p: (x: A | B) => x is A
): [A[], B[]] {
  const a: A[] = []
  const b: B[] = []
  for (const x of ab) {
    p(x) ? a.push(x) : b.push(x)
  }
  return [a, b]
}

// === Combinatorial Products ===

export function* pairs<A, B>(
  a: Iterable<A>,
  b: readonly B[]
): Generator<[A, B]> {
  for (const x of a) {
    for (const y of b) {
      yield [x, y]
    }
  }
}

export function* choose2<A>(a: readonly A[]): Generator<[A, A]> {
  for (let i = 1; i < a.length; i++) {
    for (let j = 0; j < i; j++) {
      yield [a[i], a[j]]
    }
  }
}

// Unordered pairs [a[i], a[j]] with i < j, stopping the inner scan as soon
// as p fails (designed for sweeping a sorted array).
export function* choose2_while<A>(
  a: readonly A[],
  p: (x: A, y: A) => boolean
): Generator<[A, A]> {
  for (let i = 0; i < a.length; i++) {
    for (let j = i + 1; j < a.length && p(a[i], a[j]); j++) {
      yield [a[i], a[j]]
    }
  }
}

export function* choose<A>(k: number, a: readonly A[]): Generator<A[]> {
  const n = a.length
  if (k < 0 || n < k) return
  const s = gen(k, i => k - 1 - i)
  while (true) {
    yield s.map(i => a[i])

    // Find left-most index r that can be incremented.
    let r = 0
    while (r < k && s[r] === n - 1 - r) r++

    // Finish or increment at r.
    if (r === k) return
    s[r]++

    // Reset indices before r.
    for (let i = r - 1; i >= 0; i--) s[i] = s[i + 1] + 1
  }
}

export function permutations<A>(a: readonly A[]): Generator<A[]> {
  return choose(a.length, a)
}
