// Polygon Algorithms
// ==================

import * as it from './iter'
import { Vec2 } from './vec2'

export function area(v: readonly Vec2[]): number {
  return it.sum(it.map(it.cycle(v), parallelogram_area)) / 2
}

export function perimeter(v: readonly Vec2[]): number {
  return it.sum(it.map(it.cycle(v), ([u, w]) => u.to(w).len()))
}

export function convex(v: readonly Vec2[]): boolean {
  if (v.length < 4) {
    return true
  }
  const delta = it.map(it.cycle(v), ([u, w]) => u.to(w))
  const signs = it.map(it.cycle(delta), ([u, w]) => Math.sign(u.cross(w)))
  const equal = it.map(it.cycle(signs), ([x, y]) => x === y)
  return it.forall(equal)
}

export function inside(v: readonly Vec2[], t: Vec2): boolean {
  let c = false
  for (let i = 0, j = v.length - 1; i < v.length; j = i++) {
    if (
      (v[i].y > t.y) !== (v[j].y > t.y) &&
      t.x < (v[j].x - v[i].x) * (t.y - v[i].y) / (v[j].y - v[i].y) + v[i].x
    ) {
      c = !c
    }
  }
  return c
}

// === Helpers ===

function parallelogram_area([u, w]: [Vec2, Vec2]): number {
  return u.cross(w)
}
