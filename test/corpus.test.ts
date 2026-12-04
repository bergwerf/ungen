// Corpus Differential & Golden Optimization Tests
// ===============================================

import * as assert from 'node:assert/strict'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import { compile_project } from './harness'

const example_dir = path.resolve('example')
const workload_path = path.join(example_dir, 'workload.ts')
const polygon_path = path.join(example_dir, 'polygon.ts')
const geo_path = path.join(example_dir, 'geo.ts')
const ord_path = path.join(example_dir, 'ord.ts')
const iter_path = path.join(example_dir, 'iter.ts')
const array_path = path.join(example_dir, 'array.ts')
const vec2_path = path.join(example_dir, 'vec2.ts')
const rect_path = path.join(example_dir, 'rect.ts')

const compiled = compile_project([
  workload_path,
  polygon_path,
  geo_path,
  ord_path,
  iter_path,
  array_path
])

describe('example corpus differential verification', () => {
  it('matches polygon algorithms on convex, concave, and degenerate polygons', () => {
    const base_vec = compiled.load_baseline<{ Vec2: new (x: number, y: number) => unknown }>(vec2_path)
    const opt_vec = compiled.load_optimized<{ Vec2: new (x: number, y: number) => unknown }>(vec2_path)
    const base_poly = compiled.load_baseline<Record<string, (...a: unknown[]) => unknown>>(polygon_path)
    const opt_poly = compiled.load_optimized<Record<string, (...a: unknown[]) => unknown>>(polygon_path)

    const raw_polys: [number, number][][] = [
      [],
      [[0, 0]],
      [[0, 0], [1, 0]],
      [[0, 0], [4, 0], [0, 3]],
      [[0, 0], [2, 0], [2, 2], [0, 2]],
      // Concave arrow shape
      [[0, 0], [4, 0], [2, 1], [4, 4], [0, 4]],
      // Regular hexagon
      Array.from({ length: 6 }, (_, i) => [
        Math.cos((i * Math.PI) / 3),
        Math.sin((i * Math.PI) / 3)
      ])
    ]

    for (const coords of raw_polys) {
      const bp = coords.map(([x, y]) => new base_vec.Vec2(x, y))
      const op = coords.map(([x, y]) => new opt_vec.Vec2(x, y))

      assert.deepEqual(opt_poly.area(op), base_poly.area(bp))
      assert.deepEqual(opt_poly.perimeter(op), base_poly.perimeter(bp))
      assert.deepEqual(opt_poly.convex(op), base_poly.convex(bp))
    }
  })

  it('matches geo overlapping_pairs and nearby_points', () => {
    const base_rect = compiled.load_baseline<{ Rect: new (a: number, b: number, c: number, d: number) => unknown }>(rect_path)
    const opt_rect = compiled.load_optimized<{ Rect: new (a: number, b: number, c: number, d: number) => unknown }>(rect_path)
    const base_vec = compiled.load_baseline<{ Vec2: new (x: number, y: number) => unknown }>(vec2_path)
    const opt_vec = compiled.load_optimized<{ Vec2: new (x: number, y: number) => unknown }>(vec2_path)
    const base_geo = compiled.load_baseline<Record<string, (...a: unknown[]) => unknown>>(geo_path)
    const opt_geo = compiled.load_optimized<Record<string, (...a: unknown[]) => unknown>>(geo_path)

    const raw_boxes: [number, number, number, number][] = [
      [0, 0, 2, 2],
      [1, 1, 3, 3],
      [5, 5, 6, 6],
      [2, 0, 4, 1],
      [1.5, 0.5, 2.5, 2.5],
      [5.5, 5.5, 7, 7]
    ]
    const b_boxes = raw_boxes.map(b => new base_rect.Rect(...b))
    const o_boxes = raw_boxes.map(b => new opt_rect.Rect(...b))

    assert.deepEqual(
      [...(opt_geo.overlapping_pairs(o_boxes) as Iterable<unknown>)],
      [...(base_geo.overlapping_pairs(b_boxes) as Iterable<unknown>)]
    )
    assert.equal(
      opt_geo.count_overlapping_pairs(o_boxes),
      base_geo.count_overlapping_pairs(b_boxes)
    )

    const raw_pts: [number, number][] = [
      [0, 0], [0.5, 0.2], [3, 3], [0.9, 0.1], [3.2, 2.9], [10, 10]
    ]
    const b_pts = raw_pts.map(([x, y]) => new base_vec.Vec2(x, y))
    const o_pts = raw_pts.map(([x, y]) => new opt_vec.Vec2(x, y))

    assert.deepEqual(
      [...(opt_geo.nearby_points(o_pts, 1.0) as Iterable<unknown>)],
      [...(base_geo.nearby_points(b_pts, 1.0) as Iterable<unknown>)]
    )
  })

  it('matches all representative workloads', () => {
    const base_w = compiled.load_baseline<Record<string, (...a: unknown[]) => unknown>>(workload_path)
    const opt_w = compiled.load_optimized<Record<string, (...a: unknown[]) => unknown>>(workload_path)
    const base_vec = compiled.load_baseline<{ Vec2: new (x: number, y: number) => unknown }>(vec2_path)
    const opt_vec = compiled.load_optimized<{ Vec2: new (x: number, y: number) => unknown }>(vec2_path)
    const base_rect = compiled.load_baseline<{ Rect: new (a: number, b: number, c: number, d: number) => unknown }>(rect_path)
    const opt_rect = compiled.load_optimized<{ Rect: new (a: number, b: number, c: number, d: number) => unknown }>(rect_path)

    // ring_connected
    const make_ring = (closed: boolean) => {
      const nodes = [0, 1, 2, 3].map(id => ({ id, adj: new Set<unknown>() }))
      for (let i = 0; i < 4; i++) {
        if (!closed && i === 3) continue
        const next = nodes[(i + 1) % 4]
        nodes[i].adj.add(next)
        next.adj.add(nodes[i])
      }
      return nodes
    }
    assert.equal(opt_w.ring_connected(make_ring(true)), base_w.ring_connected(make_ring(true)))
    assert.equal(opt_w.ring_connected(make_ring(false)), base_w.ring_connected(make_ring(false)))

    // ring_alternating
    const alt = [{ order: 1 }, { order: 2 }, { order: 1 }, { order: 2 }]
    const non_alt = [{ order: 1 }, { order: 2 }, { order: 2 }, { order: 1 }]
    assert.equal(opt_w.ring_alternating(alt), base_w.ring_alternating(alt))
    assert.equal(opt_w.ring_alternating(non_alt), base_w.ring_alternating(non_alt))

    // eval_product
    const vars: Record<string, number> = { scale: 2.5, unit: 4 }
    const lookup = (k: string) => vars[k] ?? 1
    assert.equal(
      opt_w.eval_product('3 scale 0.5 unit', lookup),
      base_w.eval_product('3 scale 0.5 unit', lookup)
    )

    // find_triple_sum
    const nums = [0, 2, 5, 7, 11, 13, 17]
    assert.deepEqual(opt_w.find_triple_sum(nums, 25), base_w.find_triple_sum(nums, 25))
    assert.deepEqual(opt_w.find_triple_sum(nums, 999), base_w.find_triple_sum(nums, 999))

    // bounds_of_scene
    const pts: [number, number][] = [[1, 2], [-3, 5], [4, -1]]
    const segs: [[number, number], [number, number]][] = [
      [[0, 0], [10, -4]],
      [[-5, 8], [2, 2]]
    ]
    const b_b = base_w.bounds_of_scene(
      pts.map(([x, y]) => new base_vec.Vec2(x, y)),
      segs.map(([a, b]) => [new base_vec.Vec2(...a), new base_vec.Vec2(...b)])
    )
    const o_b = opt_w.bounds_of_scene(
      pts.map(([x, y]) => new opt_vec.Vec2(x, y)),
      segs.map(([a, b]) => [new opt_vec.Vec2(...a), new opt_vec.Vec2(...b)])
    )
    assert.deepEqual({ ...(o_b as object) }, { ...(b_b as object) })

    // collision_checksum
    const boxes: [number, number, number, number][] = [
      [0, 0, 2, 2], [1, 0, 3, 2], [2.5, 1, 4, 3], [10, 10, 12, 12]
    ]
    const weights = [1.5, 2.0, 3.5, 4.0]
    assert.equal(
      opt_w.collision_checksum(boxes.map(b => new opt_rect.Rect(...b)), weights),
      base_w.collision_checksum(boxes.map(b => new base_rect.Rect(...b)), weights)
    )

    // sort_points_by_xy
    const unsorted: [number, number][] = [[2, 3], [1, 5], [2, 1], [1, 2]]
    assert.deepEqual(
      (opt_w.sort_points_by_xy(unsorted.map(([x, y]) => new opt_vec.Vec2(x, y))) as object[]).map(p => ({ ...p })),
      (base_w.sort_points_by_xy(unsorted.map(([x, y]) => new base_vec.Vec2(x, y))) as object[]).map(p => ({ ...p }))
    )
  })

  it('matches ord.lexicographic (partial fusion with zip fallback)', () => {
    const base_ord = compiled.load_baseline<Record<string, (...a: unknown[]) => unknown>>(ord_path)
    const opt_ord = compiled.load_optimized<Record<string, (...a: unknown[]) => unknown>>(ord_path)

    assert.equal(
      opt_ord.lexicographic([1, 2, 3], [1, 2, 4], opt_ord.num),
      base_ord.lexicographic([1, 2, 3], [1, 2, 4], base_ord.num)
    )
    assert.equal(
      opt_ord.lexicographic([1, 2], [1, 2, 0], opt_ord.num),
      base_ord.lexicographic([1, 2], [1, 2, 0], base_ord.num)
    )
  })
})

describe('golden AST optimization invariants', () => {
  const get_opt_js = (p: string) =>
    compiled.optimized_files.get(path.resolve(p).replace(/\.ts$/, ''))!

  it('completely eliminates generators in polygon.ts', () => {
    const js = get_opt_js(polygon_path)
    assert.doesNotMatch(js, /it\.sum|it\.map|it\.cycle|it\.forall|steps\(/)
    assert.doesNotMatch(js, /function\*/)
  })

  it('completely eliminates nested generators in geo.count_overlapping_pairs', () => {
    const js = get_opt_js(geo_path)
    const idx = js.indexOf('function count_overlapping_pairs')
    assert.ok(idx >= 0)
    const fn_code = js.slice(idx)
    assert.doesNotMatch(fn_code, /\boverlapping_pairs\(|choose2_while\(|indices\(/)
  })

  it('completely eliminates generators in workload.ts hot functions', () => {
    const js = get_opt_js(workload_path)
    assert.doesNotMatch(
      js,
      /it\.forall|it\.map|it\.cycle|it\.product|it\.flat_map|it\.concat|it\.filter|array\.choose\(|geo\.overlapping_pairs\(/
    )
    assert.doesNotMatch(js, /function\*/)
  })

  it('fuses ord.compose and ord.lexicographic completely', () => {
    const js = get_opt_js(ord_path)
    const compose_body = js.slice(
      js.indexOf('function compose'),
      js.indexOf('function first_nonzero')
    )
    assert.doesNotMatch(compose_body, /it\.map\(|it\.zip\(|first_nonzero\(/)
  })
})
