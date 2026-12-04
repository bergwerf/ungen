// Node V8 Benchmark Suite
// =======================

import * as assert from 'node:assert/strict'
import * as path from 'node:path'
import { performance } from 'node:perf_hooks'
import { compile_project } from '../test/harness'

// === Types ===

interface Bench_Row {
  readonly name: string
  readonly unopt_ms: number
  readonly opt_ms: number
  readonly hand_ms?: number
  readonly speedup: number
}

// === Deterministic Data Generators ===

function make_rng(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = Math.imul(s ^ (s >>> 15), s | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function measure<T>(
  iters: number,
  warmup: number,
  fn: () => T
): { ms: number; checksum: T } {
  let out!: T
  for (let i = 0; i < warmup; i++) out = fn()
  const t0 = performance.now()
  for (let i = 0; i < iters; i++) out = fn()
  const ms = performance.now() - t0
  return { ms, checksum: out }
}

// === Hand-Written Reference Loops ===

function hand_area(v: readonly { x: number; y: number }[]): number {
  let sum = 0
  const n = v.length
  for (let i = 0, j = n - 1; i < n; j = i++) {
    sum += v[j].x * v[i].y - v[j].y * v[i].x
  }
  return sum / 2
}

function hand_ring_alternating(edges: readonly { order: number }[]): boolean {
  const n = edges.length
  if (n === 0) return true
  for (let i = 0, j = n - 1; i < n; j = i++) {
    if (edges[j].order + edges[i].order !== 3) return false
  }
  return true
}

// === Main Benchmark Runner ===

function main(): void {
  const example_dir = path.resolve('example')
  const workload_path = path.join(example_dir, 'workload.ts')
  const polygon_path = path.join(example_dir, 'polygon.ts')
  const geo_path = path.join(example_dir, 'geo.ts')
  const vec2_path = path.join(example_dir, 'vec2.ts')
  const rect_path = path.join(example_dir, 'rect.ts')

  const compiled = compile_project([workload_path, polygon_path, geo_path])

  const b_vec = compiled.load_baseline<{ Vec2: new (x: number, y: number) => { x: number; y: number } }>(vec2_path)
  const o_vec = compiled.load_optimized<{ Vec2: new (x: number, y: number) => { x: number; y: number } }>(vec2_path)
  const b_rect = compiled.load_baseline<{ Rect: new (a: number, b: number, c: number, d: number) => unknown }>(rect_path)
  const o_rect = compiled.load_optimized<{ Rect: new (a: number, b: number, c: number, d: number) => unknown }>(rect_path)
  const b_poly = compiled.load_baseline<{
    area: (v: unknown) => number
    perimeter: (v: unknown) => number
    convex: (v: unknown) => boolean
  }>(polygon_path)
  const o_poly = compiled.load_optimized<{
    area: (v: unknown) => number
    perimeter: (v: unknown) => number
    convex: (v: unknown) => boolean
  }>(polygon_path)
  const b_w = compiled.load_baseline<{
    ring_alternating: (e: { order: number }[]) => boolean
    eval_product: (s: string, f: (k: string) => number) => number
    find_triple_sum: (a: number[], t: number) => number[] | undefined
    bounds_of_scene: (p: unknown[], s: unknown[]) => { x0: number; y0: number; x1: number; y1: number }
    collision_checksum: (r: unknown[], w: number[]) => number
  }>(workload_path)
  const o_w = compiled.load_optimized<{
    ring_alternating: (e: { order: number }[]) => boolean
    eval_product: (s: string, f: (k: string) => number) => number
    find_triple_sum: (a: number[], t: number) => number[] | undefined
    bounds_of_scene: (p: unknown[], s: unknown[]) => { x0: number; y0: number; x1: number; y1: number }
    collision_checksum: (r: unknown[], w: number[]) => number
  }>(workload_path)

  // Prepare polygon dataset (mix of 3-, 4-, 6-, and 8-vertex polygons).
  const rng = make_rng(1337)
  const raw_polys: [number, number][][] = []
  for (let i = 0; i < 60; i++) {
    const sides = [3, 4, 6, 8][i % 4]
    const cx = rng() * 100
    const cy = rng() * 100
    const radius = 5 + rng() * 20
    const pts: [number, number][] = []
    for (let k = 0; k < sides; k++) {
      const a = (k / sides) * Math.PI * 2
      const r = i % 5 === 0 && k % 2 === 1 ? radius * 0.45 : radius
      pts.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r])
    }
    raw_polys.push(pts)
  }
  const b_polys = raw_polys.map(p => p.map(([x, y]) => new b_vec.Vec2(x, y)))
  const o_polys = raw_polys.map(p => p.map(([x, y]) => new o_vec.Vec2(x, y)))

  // Prepare 2D bounding boxes for sweep-and-prune collision detection.
  const raw_boxes: [number, number, number, number][] = []
  const weights: number[] = []
  for (let i = 0; i < 320; i++) {
    const x = rng() * 200
    const y = rng() * 200
    const w = 3 + rng() * 14
    const h = 3 + rng() * 14
    raw_boxes.push([x, y, x + w, y + h])
    weights.push(0.5 + rng() * 3)
  }
  const b_boxes = raw_boxes.map(b => new b_rect.Rect(...b))
  const o_boxes = raw_boxes.map(b => new o_rect.Rect(...b))

  // Prepare rings, expressions, triples, and scene geometry.
  const rings = Array.from({ length: 40 }, (_, i) =>
    Array.from({ length: 6 }, (_, k) => ({
      order: i % 3 === 0 && k === 4 ? 1 : (k % 2) + 1
    }))
  )
  const exprs = [
    '2.5 scale 4 unit 0.5',
    '1.25 alpha 3 beta 2',
    '10 unit 0.25 scale 1.5'
  ]
  const vars: Record<string, number> = { scale: 2.5, unit: 4, alpha: 1.5, beta: 0.75 }
  const lookup = (k: string) => vars[k] ?? 1
  const triple_nums = Array.from({ length: 24 }, (_, i) => i + 1)

  const b_pts = raw_polys.flat().map(([x, y]) => new b_vec.Vec2(x, y))
  const o_pts = raw_polys.flat().map(([x, y]) => new o_vec.Vec2(x, y))
  const b_segs = raw_polys.map(p => [
    new b_vec.Vec2(p[0][0], p[0][1]),
    new b_vec.Vec2(p[1][0], p[1][1])
  ])
  const o_segs = raw_polys.map(p => [
    new o_vec.Vec2(p[0][0], p[0][1]),
    new o_vec.Vec2(p[1][0], p[1][1])
  ])

  const rows: Bench_Row[] = []

  // 1. polygon.area (180k polygon calls)
  {
    const iters = 3000
    const u = measure(iters, 200, () => {
      let s = 0
      for (let i = 0; i < b_polys.length; i++) s += b_poly.area(b_polys[i])
      return s
    })
    const o = measure(iters, 200, () => {
      let s = 0
      for (let i = 0; i < o_polys.length; i++) s += o_poly.area(o_polys[i])
      return s
    })
    const h = measure(iters, 200, () => {
      let s = 0
      for (let i = 0; i < b_polys.length; i++) s += hand_area(b_polys[i])
      return s
    })
    assert.ok(Math.abs(u.checksum - o.checksum) < 1e-6)
    assert.ok(Math.abs(u.checksum - h.checksum) < 1e-6)
    rows.push({
      name: 'polygon.area (180k calls)',
      unopt_ms: u.ms,
      opt_ms: o.ms,
      hand_ms: h.ms,
      speedup: u.ms / o.ms
    })
  }

  // 2. polygon.convex (3-deep nested cycle + map + forall)
  {
    const iters = 1200
    const u = measure(iters, 100, () => {
      let c = 0
      for (let i = 0; i < b_polys.length; i++) if (b_poly.convex(b_polys[i])) c++
      return c
    })
    const o = measure(iters, 100, () => {
      let c = 0
      for (let i = 0; i < o_polys.length; i++) if (o_poly.convex(o_polys[i])) c++
      return c
    })
    assert.equal(u.checksum, o.checksum)
    rows.push({
      name: 'polygon.convex (72k calls)',
      unopt_ms: u.ms,
      opt_ms: o.ms,
      speedup: u.ms / o.ms
    })
  }

  // 3. geo.overlapping_pairs (320 boxes, sweep-and-prune)
  {
    const iters = 400
    const u = measure(iters, 40, () => b_w.collision_checksum(b_boxes, weights))
    const o = measure(iters, 40, () => o_w.collision_checksum(o_boxes, weights))
    assert.ok(Math.abs(u.checksum - o.checksum) < 1e-6)
    rows.push({
      name: 'overlapping_pairs (320 boxes x400)',
      unopt_ms: u.ms,
      opt_ms: o.ms,
      speedup: u.ms / o.ms
    })
  }

  // 4. ring_alternating (4-stage pipeline with early exit)
  {
    const iters = 3000
    const u = measure(iters, 200, () => {
      let c = 0
      for (let i = 0; i < rings.length; i++) if (b_w.ring_alternating(rings[i])) c++
      return c
    })
    const o = measure(iters, 200, () => {
      let c = 0
      for (let i = 0; i < rings.length; i++) if (o_w.ring_alternating(rings[i])) c++
      return c
    })
    const h = measure(iters, 200, () => {
      let c = 0
      for (let i = 0; i < rings.length; i++) if (hand_ring_alternating(rings[i])) c++
      return c
    })
    assert.equal(u.checksum, o.checksum)
    assert.equal(u.checksum, h.checksum)
    rows.push({
      name: 'ring_alternating (120k calls)',
      unopt_ms: u.ms,
      opt_ms: o.ms,
      hand_ms: h.ms,
      speedup: u.ms / o.ms
    })
  }

  // 5. eval_product (anonymous function* inside flat_map)
  {
    const iters = 4000
    const u = measure(iters, 200, () => {
      let s = 0
      for (let i = 0; i < exprs.length; i++) s += b_w.eval_product(exprs[i], lookup)
      return s
    })
    const o = measure(iters, 200, () => {
      let s = 0
      for (let i = 0; i < exprs.length; i++) s += o_w.eval_product(exprs[i], lookup)
      return s
    })
    assert.ok(Math.abs(u.checksum - o.checksum) < 1e-6)
    rows.push({
      name: 'eval_product (flat_map + fn*, 12k)',
      unopt_ms: u.ms,
      opt_ms: o.ms,
      speedup: u.ms / o.ms
    })
  }

  // 6. find_triple_sum (array.choose with break & continue)
  {
    const iters = 250
    const u = measure(iters, 20, () => b_w.find_triple_sum(triple_nums, 60))
    const o = measure(iters, 20, () => o_w.find_triple_sum(triple_nums, 60))
    assert.deepEqual(u.checksum, o.checksum)
    rows.push({
      name: 'find_triple_sum (choose(3, 24) x250)',
      unopt_ms: u.ms,
      opt_ms: o.ms,
      speedup: u.ms / o.ms
    })
  }

  // 7. bounds_of_scene (concat + filter + flat_map)
  {
    const iters = 1500
    const u = measure(iters, 100, () => b_w.bounds_of_scene(b_pts, b_segs))
    const o = measure(iters, 100, () => o_w.bounds_of_scene(o_pts, o_segs))
    assert.deepEqual({ ...u.checksum }, { ...o.checksum })
    rows.push({
      name: 'bounds_of_scene (concat x1500)',
      unopt_ms: u.ms,
      opt_ms: o.ms,
      speedup: u.ms / o.ms
    })
  }

  console.log('\nungen V8 Benchmark Results (Node ' + process.version + ')')
  console.log('='.repeat(78))
  console.log(
    'Benchmark'.padEnd(38) +
      'Unopt (ms)'.padStart(12) +
      'ungen (ms)'.padStart(12) +
      'Hand (ms)'.padStart(11) +
      'Speedup'.padStart(10)
  )
  console.log('-'.repeat(78))
  for (const r of rows) {
    const hand = r.hand_ms !== undefined ? r.hand_ms.toFixed(2) : '-'
    console.log(
      r.name.padEnd(38) +
        r.unopt_ms.toFixed(2).padStart(12) +
        r.opt_ms.toFixed(2).padStart(12) +
        hand.padStart(11) +
        `${r.speedup.toFixed(1)}x`.padStart(10)
    )
  }
  console.log('-'.repeat(78))
  console.log(
    `Transform stats: ${compiled.stats.generators_inlined} generators, ` +
      `${compiled.stats.consumers_inlined} consumers, ` +
      `${compiled.stats.callbacks_inlined} callbacks, ` +
      `${compiled.stats.tuples_eliminated} tuples eliminated, ` +
      `${compiled.stats.array_loops_lowered} array loops lowered.\n`
  )
}

main()
