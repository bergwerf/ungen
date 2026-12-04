// Representative Workloads
// ========================

import * as array from './array'
import * as geo from './geo'
import * as it from './iter'
import * as ord from './ord'
import * as polygon from './polygon'
import { Rect } from './rect'
import { Vec2 } from './vec2'

// === Types ===

export interface Graph_Node {
  readonly id: number
  readonly adj: ReadonlySet<Graph_Node>
}

export interface Edge_Record {
  readonly order: number
}

// === Graph and Ring Predicates ===

export const ring_connected = (nodes: readonly Graph_Node[]) =>
  it.forall(it.map(it.cycle(nodes), ([x, y]) => x.adj.has(y)))

export const ring_alternating = (edges: readonly Edge_Record[]) =>
  it.forall(
    it.map(
      it.cycle(it.map(edges, e => e.order)),
      ([o1, o2]) => o1 + o2 === 3
    )
  )

// === Expression Evaluator (Anonymous Generator in flat_map) ===

const token_re = /([+-]?\d*\.?\d+)|([a-z_]+)|\s/g

export function eval_product(
  expr: string,
  lookup: (name: string) => number
): number {
  return it.product(
    it.flat_map(expr.matchAll(token_re), function* (m) {
      if (m[1]) yield Number(m[1])
      else if (m[2]) yield lookup(m[2])
    })
  )
}

// === Combinatorial Search with Early Exit ===

export function find_triple_sum(
  nums: readonly number[],
  target: number
): number[] | undefined {
  let found: number[] | undefined
  for (const triple of array.choose(3, nums)) {
    if (triple[0] === 0) continue
    if (triple[0] + triple[1] + triple[2] === target) {
      found = triple
      break
    }
  }
  return found
}

// === Multi-Source Bounding Box (concat + map + flat_map) ===

export function bounds_of_scene(
  points: readonly Vec2[],
  segments: readonly [Vec2, Vec2][]
): Rect {
  let x0 = Infinity
  let y0 = Infinity
  let x1 = -Infinity
  let y1 = -Infinity
  for (const p of it.concat<Vec2>([
    it.filter(points, p => p.x >= -1e6),
    it.flat_map(segments, ([a, b]) => [a, b])
  ])) {
    if (p.x < x0) x0 = p.x
    if (p.y < y0) y0 = p.y
    if (p.x > x1) x1 = p.x
    if (p.y > y1) y1 = p.y
  }
  return new Rect(x0, y0, x1, y1)
}

// === Polygon Mesh Batch Workload ===

export function mesh_metrics(polys: readonly (readonly Vec2[])[]): {
  total_area: number
  convex_count: number
} {
  let total_area = 0
  let convex_count = 0
  for (let i = 0; i < polys.length; i++) {
    const p = polys[i]
    total_area += Math.abs(polygon.area(p))
    if (polygon.convex(p)) {
      convex_count++
    }
  }
  return { total_area, convex_count }
}

// === Sweep-and-Prune Collision Energy ===

export function collision_checksum(
  rects: readonly Rect[],
  weights: readonly number[]
): number {
  let acc = 0
  for (const [i, j] of geo.overlapping_pairs(rects)) {
    acc += (i + 1) * weights[j] + (j + 1) * weights[i]
  }
  return acc
}

// === Multi-Key Comparator ===

export function sort_points_by_xy(points: readonly Vec2[]): Vec2[] {
  const cmp = ord.compose<Vec2>(
    (a, b) => a.x - b.x,
    (a, b) => a.y - b.y
  )
  return [...points].sort(cmp)
}
