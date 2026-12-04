// Ordering Utilities
// ==================

import * as it from './iter'

// === Types ===

// a < b : cmp(a, b) < 0
// a = b : cmp(a, b) = 0
// a > b : cmp(a, b) > 0
export type Cmp<T> = (a: T, b: T) => number

// === Comparators ===

export const builtin = <T>(a: T, b: T) =>
  a === b ? 0 : a < b ? -1 : 1

export const num = (a: number, b: number) => a - b

export const map = <S, T>(f: (x: S) => T, cmp: Cmp<T>): Cmp<S> =>
  (a, b) => cmp(f(a), f(b))

export function compose<T>(...cs: Cmp<T>[]): Cmp<T> {
  return (a, b) => first_nonzero(it.map(cs, c => c(a, b))) ?? 0
}

export function lexicographic<T>(a: T[], b: T[], cmp: Cmp<T>): number {
  const c = it.map(it.zip(a, b), x => cmp(x[0], x[1]))
  return first_nonzero(c) ?? a.length - b.length
}

// === Helpers ===

function first_nonzero(c: Iterable<number>): number | undefined {
  for (const x of c) {
    if (x !== 0) {
      return x
    }
  }
}
