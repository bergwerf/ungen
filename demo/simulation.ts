// Live Geometry Simulation & Benchmark Workloads
// ==============================================
// Each computation is written twice with identical generator pipelines:
// once optimized by ungen, and once inside `// ungen-disable` ... `// ungen-enable`.

import * as array from '../example/array'
import * as it from '../example/iter'
import * as ord from '../example/ord'
import { Rect } from '../example/rect'
import { Vec2 } from '../example/vec2'

// === Types ===

export interface Body {
  x: number
  y: number
  vx: number
  vy: number
  angle: number
  omega: number
  readonly local: readonly Vec2[]
  world: Vec2[]
  box: Rect
  convex: boolean
  colliding: boolean
}

export interface Frame_Stats {
  readonly total_area: number
  readonly total_perimeter: number
  readonly convex_count: number
  readonly pairs: [number, number][]
  readonly checksum: number
}

// === Scene Generation ===

export function create_bodies(count: number, width: number, height: number): Body[] {
  let seed = 20260412
  const rand = () => {
    seed = (seed + 0x6d2b79f5) >>> 0
    let t = Math.imul(seed ^ (seed >>> 15), seed | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }

  const bodies: Body[] = []
  for (let i = 0; i < count; i++) {
    const sides = [3, 4, 5, 6, 8][i % 5]
    const radius = 9 + rand() * 14
    const concave = i % 4 === 0 && sides >= 6
    const local: Vec2[] = []
    for (let k = 0; k < sides; k++) {
      const a = (k / sides) * Math.PI * 2
      const r = concave && k % 2 === 1 ? radius * 0.45 : radius
      local.push(new Vec2(Math.cos(a) * r, Math.sin(a) * r))
    }
    const x = 30 + rand() * (width - 60)
    const y = 30 + rand() * (height - 60)
    const speed = 18 + rand() * 36
    const dir = rand() * Math.PI * 2
    const body: Body = {
      x,
      y,
      vx: Math.cos(dir) * speed,
      vy: Math.sin(dir) * speed,
      angle: rand() * Math.PI * 2,
      omega: (rand() - 0.5) * 1.6,
      local,
      world: local.map(p => new Vec2(p.x + x, p.y + y)),
      box: Rect.around(local),
      convex: !concave,
      colliding: false
    }
    update_world(body)
    bodies.push(body)
  }
  return bodies
}

export function step_bodies(
  bodies: Body[],
  dt: number,
  width: number,
  height: number
): void {
  const pad = 22
  for (let i = 0; i < bodies.length; i++) {
    const b = bodies[i]
    b.x += b.vx * dt
    b.y += b.vy * dt
    b.angle += b.omega * dt
    if (b.x < pad) {
      b.x = pad
      b.vx = Math.abs(b.vx)
    } else if (b.x > width - pad) {
      b.x = width - pad
      b.vx = -Math.abs(b.vx)
    }
    if (b.y < pad) {
      b.y = pad
      b.vy = Math.abs(b.vy)
    } else if (b.y > height - pad) {
      b.y = height - pad
      b.vy = -Math.abs(b.vy)
    }
    update_world(b)
  }
}

function update_world(b: Body): void {
  const c = Math.cos(b.angle)
  const s = Math.sin(b.angle)
  let x0 = Infinity
  let y0 = Infinity
  let x1 = -Infinity
  let y1 = -Infinity
  for (let i = 0; i < b.local.length; i++) {
    const p = b.local[i]
    const wx = b.x + p.x * c - p.y * s
    const wy = b.y + p.x * s + p.y * c
    b.world[i] = new Vec2(wx, wy)
    if (wx < x0) x0 = wx
    if (wy < y0) y0 = wy
    if (wx > x1) x1 = wx
    if (wy > y1) y1 = wy
  }
  b.box = new Rect(x0, y0, x1, y1)
}

// === Optimized Generator Pipelines (Transformed by ungen) ===

function* overlapping_pairs_opt(rects: readonly Rect[]): Generator<[number, number]> {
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

export function polygon_area_opt(v: readonly Vec2[]): number {
  return it.sum(it.map(it.cycle(v), ([u, w]) => u.cross(w))) / 2
}

export function polygon_perimeter_opt(v: readonly Vec2[]): number {
  return it.sum(it.map(it.cycle(v), ([u, w]) => u.to(w).len()))
}

export function polygon_convex_opt(v: readonly Vec2[]): boolean {
  if (v.length < 4) return true
  const delta = it.map(it.cycle(v), ([u, w]) => u.to(w))
  const signs = it.map(it.cycle(delta), ([u, w]) => Math.sign(u.cross(w)))
  const equal = it.map(it.cycle(signs), ([x, y]) => x === y)
  return it.forall(equal)
}

export function sweep_collisions_opt(rects: readonly Rect[]): [number, number][] {
  const hits: [number, number][] = []
  for (const [i, j] of overlapping_pairs_opt(rects)) {
    hits.push([i, j])
  }
  return hits
}

export function ring_check_opt(orders: readonly number[]): boolean {
  return it.forall(
    it.map(
      it.cycle(it.map(orders, o => o)),
      ([o1, o2]) => o1 + o2 === 3
    )
  )
}

export function analyze_scene_opt(bodies: readonly Body[]): Frame_Stats {
  let total_area = 0
  let total_perimeter = 0
  let convex_count = 0
  const boxes: Rect[] = new Array(bodies.length)

  for (let i = 0; i < bodies.length; i++) {
    const b = bodies[i]
    boxes[i] = b.box
    total_area += Math.abs(polygon_area_opt(b.world))
    total_perimeter += polygon_perimeter_opt(b.world)
    const is_conv = polygon_convex_opt(b.world)
    b.convex = is_conv
    b.colliding = false
    if (is_conv) convex_count++
  }

  const pairs = sweep_collisions_opt(boxes)
  let pair_hash = 0
  for (let k = 0; k < pairs.length; k++) {
    const [i, j] = pairs[k]
    bodies[i].colliding = true
    bodies[j].colliding = true
    pair_hash += (i + 1) * 31 + (j + 1)
  }

  const checksum = Math.round(total_area * 100) + convex_count * 1000 + pair_hash
  return { total_area, total_perimeter, convex_count, pairs, checksum }
}

// === Unoptimized Baseline (Disabled via // ungen-disable) ===

// ungen-disable
function* overlapping_pairs_unopt(rects: readonly Rect[]): Generator<[number, number]> {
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

export function polygon_area_unopt(v: readonly Vec2[]): number {
  return it.sum(it.map(it.cycle(v), ([u, w]) => u.cross(w))) / 2
}

export function polygon_perimeter_unopt(v: readonly Vec2[]): number {
  return it.sum(it.map(it.cycle(v), ([u, w]) => u.to(w).len()))
}

export function polygon_convex_unopt(v: readonly Vec2[]): boolean {
  if (v.length < 4) return true
  const delta = it.map(it.cycle(v), ([u, w]) => u.to(w))
  const signs = it.map(it.cycle(delta), ([u, w]) => Math.sign(u.cross(w)))
  const equal = it.map(it.cycle(signs), ([x, y]) => x === y)
  return it.forall(equal)
}

export function sweep_collisions_unopt(rects: readonly Rect[]): [number, number][] {
  const hits: [number, number][] = []
  for (const [i, j] of overlapping_pairs_unopt(rects)) {
    hits.push([i, j])
  }
  return hits
}

export function ring_check_unopt(orders: readonly number[]): boolean {
  return it.forall(
    it.map(
      it.cycle(it.map(orders, o => o)),
      ([o1, o2]) => o1 + o2 === 3
    )
  )
}

export function analyze_scene_unopt(bodies: readonly Body[]): Frame_Stats {
  let total_area = 0
  let total_perimeter = 0
  let convex_count = 0
  const boxes: Rect[] = new Array(bodies.length)

  for (let i = 0; i < bodies.length; i++) {
    const b = bodies[i]
    boxes[i] = b.box
    total_area += Math.abs(polygon_area_unopt(b.world))
    total_perimeter += polygon_perimeter_unopt(b.world)
    const is_conv = polygon_convex_unopt(b.world)
    b.convex = is_conv
    b.colliding = false
    if (is_conv) convex_count++
  }

  const pairs = sweep_collisions_unopt(boxes)
  let pair_hash = 0
  for (let k = 0; k < pairs.length; k++) {
    const [i, j] = pairs[k]
    bodies[i].colliding = true
    bodies[j].colliding = true
    pair_hash += (i + 1) * 31 + (j + 1)
  }

  const checksum = Math.round(total_area * 100) + convex_count * 1000 + pair_hash
  return { total_area, total_perimeter, convex_count, pairs, checksum }
}
// ungen-enable
