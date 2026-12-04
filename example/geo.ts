// Computational Geometry
// ======================

import * as array from './array'
import * as it from './iter'
import * as ord from './ord'
import { Rect } from './rect'
import { Vec2 } from './vec2'

export function* overlapping_pairs(
  rects: readonly Rect[]
): Generator<[number, number]> {
  const order = [...it.indices(rects)].sort(
    ord.map(i => rects[i].x0, ord.num)
  )
  const x_overlap = (i: number, j: number) => rects[j].x0 <= rects[i].x1
  for (const [i, j] of array.choose2_while(order, x_overlap)) {
    if (!rects[i].apart(rects[j])) {
      yield i < j ? [i, j] : [j, i]
    }
  }
}

export function* nearby_points(
  points: readonly Vec2[],
  radius: number
): Generator<[number, number]> {
  const r2 = radius * radius
  const order = [...it.indices(points)].sort(
    ord.map(i => points[i].x, ord.num)
  )
  const x_close = (i: number, j: number) => points[j].x - points[i].x <= radius
  for (const [i, j] of array.choose2_while(order, x_close)) {
    if (points[i].dist_sq(points[j]) <= r2) {
      yield i < j ? [i, j] : [j, i]
    }
  }
}

export function count_overlapping_pairs(rects: readonly Rect[]): number {
  let hits = 0
  for (const [i, j] of overlapping_pairs(rects)) {
    if (i < j) {
      hits++
    }
  }
  return hits
}
