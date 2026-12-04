// Interactive Live Demo Entry Point
// =================================

import { modules } from 'virtual:ungen-inspect'
import * as sim from './simulation'

// === State ===

const canvas = document.getElementById('scene-canvas') as HTMLCanvasElement
const ctx = canvas.getContext('2d')!
const btn_opt = document.getElementById('btn-mode-opt') as HTMLButtonElement
const btn_unopt = document.getElementById('btn-mode-unopt') as HTMLButtonElement
const rng_count = document.getElementById('rng-count') as HTMLInputElement
const rng_passes = document.getElementById('rng-passes') as HTMLInputElement
const lbl_count = document.getElementById('lbl-count') as HTMLElement
const lbl_passes = document.getElementById('lbl-passes') as HTMLElement
const m_compute = document.getElementById('m-compute') as HTMLElement
const m_mode_note = document.getElementById('m-mode-note') as HTMLElement
const m_fps = document.getElementById('m-fps') as HTMLElement
const m_pairs = document.getElementById('m-pairs') as HTMLElement
const m_convex = document.getElementById('m-convex') as HTMLElement
const m_area = document.getElementById('m-area') as HTMLElement
const m_verify = document.getElementById('m-verify') as HTMLElement
const highlight_card = m_compute.closest('.metric-card') as HTMLElement
const btn_bench = document.getElementById('btn-run-bench') as HTMLButtonElement
const bench_results = document.getElementById('bench-results') as HTMLElement
const compile_stats = document.getElementById('compile-stats') as HTMLElement
const code_orig = document.getElementById('code-original') as HTMLElement
const code_trans = document.getElementById('code-transformed') as HTMLElement
const code_tabs = document.getElementById('code-tabs') as HTMLElement

let use_optimized = true
let passes_per_frame = Number(rng_passes.value)
let bodies = sim.create_bodies(Number(rng_count.value), canvas.width, canvas.height)
let last_time = performance.now()
let smooth_compute_ms = 0
let smooth_fps = 60
let frame_count = 0

// === Compile Stats & Code Inspector ===

function render_compile_stats(): void {
  const mod = modules['simulation.ts']
  if (!mod) return
  const s = mod.stats
  const pills = [
    `${s.generators_inlined} generators inlined`,
    `${s.consumers_inlined} consumers inlined`,
    `${s.callbacks_inlined} callbacks fused`,
    `${s.tuples_eliminated} tuples eliminated`,
    `${s.array_loops_lowered} array loops lowered`
  ]
  compile_stats.innerHTML = pills
    .map(p => `<span class="pill">${p}</span>`)
    .join('')
}

function extract_function_block(source: string, name: string): string {
  const patterns = [
    new RegExp(`(?:export\\s+)?function\\*?\\s+${name}\\b`),
    new RegExp(`function\\*?\\s+${name}\\b`)
  ]
  let start = -1
  for (const re of patterns) {
    const m = re.exec(source)
    if (m) {
      start = m.index
      break
    }
  }
  if (start < 0) return `// Function ${name} not found`

  let depth = 0
  let opened = false
  for (let i = start; i < source.length; i++) {
    const ch = source[i]
    if (ch === '{') {
      depth++
      opened = true
    } else if (ch === '}') {
      depth--
      if (opened && depth === 0) {
        return source.slice(start, i + 1)
      }
    }
  }
  return source.slice(start, start + 600)
}

function render_code_tab(base_name: string): void {
  const mod = modules['simulation.ts']
  if (!mod) return
  const fn_name = `${base_name}_opt`
  let orig = extract_function_block(mod.original, fn_name)
  if (base_name === 'sweep_collisions') {
    const gen_src = extract_function_block(mod.original, 'overlapping_pairs_opt')
    orig = `${gen_src}\n\n${orig}`
  }
  const trans = extract_function_block(mod.transformed, fn_name)
  code_orig.textContent = orig
  code_trans.textContent = trans
}

code_tabs.addEventListener('click', e => {
  const btn = (e.target as HTMLElement).closest('button[data-fn]') as HTMLButtonElement | null
  if (!btn) return
  for (const b of code_tabs.querySelectorAll('button')) {
    b.classList.remove('active')
  }
  btn.classList.add('active')
  render_code_tab(btn.dataset.fn!)
})

// === Controls ===

function set_mode(opt: boolean): void {
  use_optimized = opt
  smooth_compute_ms = 0
  btn_opt.classList.toggle('active', opt)
  btn_unopt.classList.toggle('active-unopt', !opt)
  highlight_card.classList.toggle('unopt', !opt)
  m_mode_note.textContent = opt
    ? 'Running ungen fused loops'
    : 'Running unmodified function* generators'
}

btn_opt.addEventListener('click', () => set_mode(true))
btn_unopt.addEventListener('click', () => set_mode(false))

rng_count.addEventListener('input', () => {
  const n = Number(rng_count.value)
  lbl_count.textContent = String(n)
  bodies = sim.create_bodies(n, canvas.width, canvas.height)
  verify_current_scene()
})

rng_passes.addEventListener('input', () => {
  passes_per_frame = Number(rng_passes.value)
  lbl_passes.textContent = String(passes_per_frame)
})

// === Differential Verification ===

function verify_current_scene(): void {
  const opt_stats = sim.analyze_scene_opt(bodies)
  const unopt_stats = sim.analyze_scene_unopt(bodies)
  const match =
    opt_stats.checksum === unopt_stats.checksum &&
    opt_stats.convex_count === unopt_stats.convex_count &&
    opt_stats.pairs.length === unopt_stats.pairs.length
  m_verify.classList.toggle('fail', !match)
  m_verify.textContent = match
    ? `Exact match (#${opt_stats.checksum})`
    : `Mismatch: ${opt_stats.checksum} vs ${unopt_stats.checksum}`
}

// === Canvas Renderer ===

function render_scene(stats: sim.Frame_Stats): void {
  ctx.clearRect(0, 0, canvas.width, canvas.height)

  // Draw collision connector segments between overlapping polygon centers.
  ctx.strokeStyle = 'rgba(217, 72, 15, 0.45)'
  ctx.lineWidth = 1.25
  ctx.beginPath()
  for (let k = 0; k < stats.pairs.length; k++) {
    const [i, j] = stats.pairs[k]
    ctx.moveTo(bodies[i].x, bodies[i].y)
    ctx.lineTo(bodies[j].x, bodies[j].y)
  }
  ctx.stroke()

  for (let i = 0; i < bodies.length; i++) {
    const b = bodies[i]
    const pts = b.world
    ctx.beginPath()
    ctx.moveTo(pts[0].x, pts[0].y)
    for (let k = 1; k < pts.length; k++) {
      ctx.lineTo(pts[k].x, pts[k].y)
    }
    ctx.closePath()

    if (b.colliding) {
      ctx.fillStyle = 'rgba(217, 72, 15, 0.22)'
      ctx.strokeStyle = '#d9480f'
      ctx.lineWidth = 1.5
    } else if (b.convex) {
      ctx.fillStyle = 'rgba(43, 125, 233, 0.14)'
      ctx.strokeStyle = '#2b7de9'
      ctx.lineWidth = 1
    } else {
      ctx.fillStyle = 'rgba(123, 97, 255, 0.16)'
      ctx.strokeStyle = '#7b61ff'
      ctx.lineWidth = 1
    }
    ctx.fill()
    ctx.stroke()
  }
}

// === Animation Loop ===

function tick(now: number): void {
  const dt = Math.min(0.05, (now - last_time) / 1000)
  last_time = now
  if (dt > 0) {
    const inst_fps = 1 / dt
    smooth_fps = smooth_fps * 0.9 + inst_fps * 0.1
  }

  sim.step_bodies(bodies, dt, canvas.width, canvas.height)

  const t0 = performance.now()
  let stats!: sim.Frame_Stats
  for (let p = 0; p < passes_per_frame; p++) {
    stats = use_optimized
      ? sim.analyze_scene_opt(bodies)
      : sim.analyze_scene_unopt(bodies)
  }
  const compute_ms = performance.now() - t0
  smooth_compute_ms =
    smooth_compute_ms === 0 ? compute_ms : smooth_compute_ms * 0.85 + compute_ms * 0.15

  render_scene(stats)

  frame_count++
  if (frame_count % 6 === 0) {
    m_compute.textContent = `${smooth_compute_ms.toFixed(2)} ms`
    m_fps.textContent = `${Math.round(smooth_fps)} fps`
    m_pairs.textContent = String(stats.pairs.length)
    m_convex.textContent = `${stats.convex_count} / ${bodies.length}`
    m_area.textContent = `${Math.round(stats.total_area)}`
  }

  requestAnimationFrame(tick)
}

// === Side-by-Side Live Benchmark ===

interface Live_Bench_Case {
  readonly name: string
  readonly desc: string
  readonly run_opt: () => number
  readonly run_unopt: () => number
}

function measure_ms(fn: () => number): { ms: number; checksum: number } {
  // Warmup
  fn()
  const t0 = performance.now()
  const checksum = fn()
  const ms = performance.now() - t0
  return { ms, checksum }
}

function run_live_benchmarks(): void {
  btn_bench.disabled = true
  btn_bench.textContent = 'Running...'

  setTimeout(() => {
    const polys = bodies.map(b => b.world)
    const boxes = bodies.map(b => b.box)
    const rings = Array.from({ length: 60 }, (_, i) =>
      Array.from({ length: 6 }, (_, k) =>
        i % 3 === 0 && k === 3 ? 1 : (k % 2) + 1
      )
    )

    const cases: Live_Bench_Case[] = [
      {
        name: 'Polygon Area (it.sum + it.map + it.cycle)',
        desc: `${polys.length} polygons × 250 passes`,
        run_opt: () => {
          let acc = 0
          for (let r = 0; r < 250; r++) {
            for (let i = 0; i < polys.length; i++) acc += sim.polygon_area_opt(polys[i])
          }
          return Math.round(acc * 100)
        },
        run_unopt: () => {
          let acc = 0
          for (let r = 0; r < 250; r++) {
            for (let i = 0; i < polys.length; i++) acc += sim.polygon_area_unopt(polys[i])
          }
          return Math.round(acc * 100)
        }
      },
      {
        name: 'Polygon Convexity (3-deep nested cycle + map + forall)',
        desc: `${polys.length} polygons × 120 passes`,
        run_opt: () => {
          let c = 0
          for (let r = 0; r < 120; r++) {
            for (let i = 0; i < polys.length; i++) if (sim.polygon_convex_opt(polys[i])) c++
          }
          return c
        },
        run_unopt: () => {
          let c = 0
          for (let r = 0; r < 120; r++) {
            for (let i = 0; i < polys.length; i++) if (sim.polygon_convex_unopt(polys[i])) c++
          }
          return c
        }
      },
      {
        name: 'Sweep-and-Prune Collisions (overlapping_pairs + choose2_while + indices)',
        desc: `${boxes.length} boxes × 80 passes`,
        run_opt: () => {
          let c = 0
          for (let r = 0; r < 80; r++) c += sim.sweep_collisions_opt(boxes).length
          return c
        },
        run_unopt: () => {
          let c = 0
          for (let r = 0; r < 80; r++) c += sim.sweep_collisions_unopt(boxes).length
          return c
        }
      },
      {
        name: 'Ring Alternating Check (4-stage pipeline with early exit)',
        desc: '60 rings × 1200 passes',
        run_opt: () => {
          let c = 0
          for (let r = 0; r < 1200; r++) {
            for (let i = 0; i < rings.length; i++) if (sim.ring_check_opt(rings[i])) c++
          }
          return c
        },
        run_unopt: () => {
          let c = 0
          for (let r = 0; r < 1200; r++) {
            for (let i = 0; i < rings.length; i++) if (sim.ring_check_unopt(rings[i])) c++
          }
          return c
        }
      },
      {
        name: 'Full Frame Analysis (Area + Perimeter + Convexity + Collisions)',
        desc: `${bodies.length} bodies × 40 passes`,
        run_opt: () => {
          let h = 0
          for (let r = 0; r < 40; r++) h += sim.analyze_scene_opt(bodies).checksum
          return h
        },
        run_unopt: () => {
          let h = 0
          for (let r = 0; r < 40; r++) h += sim.analyze_scene_unopt(bodies).checksum
          return h
        }
      }
    ]

    const html: string[] = []
    for (const c of cases) {
      const unopt = measure_ms(c.run_unopt)
      const opt = measure_ms(c.run_opt)
      const speedup = unopt.ms / Math.max(opt.ms, 0.001)
      const match = unopt.checksum === opt.checksum
      const max_ms = Math.max(unopt.ms, opt.ms, 0.01)
      const unopt_pct = Math.max(2, (unopt.ms / max_ms) * 100)
      const opt_pct = Math.max(2, (opt.ms / max_ms) * 100)

      html.push(`
        <div class="bench-row">
          <div class="bench-row-head">
            <div>
              <div class="bench-name">${c.name}</div>
              <div class="subtitle">${c.desc}</div>
            </div>
            <div class="bench-badges">
              <span class="badge-match">${match ? `Checksum match (#${opt.checksum})` : 'MISMATCH'}</span>
              <span class="badge-speedup">${speedup.toFixed(1)}x faster</span>
            </div>
          </div>
          <div class="bar-track">
            <span>Unoptimized</span>
            <div class="bar-outer"><div class="bar-fill unopt" style="width:${unopt_pct.toFixed(1)}%"></div></div>
            <span class="bar-time">${unopt.ms.toFixed(2)} ms</span>
          </div>
          <div class="bar-track">
            <span>ungen</span>
            <div class="bar-outer"><div class="bar-fill opt" style="width:${opt_pct.toFixed(1)}%"></div></div>
            <span class="bar-time">${opt.ms.toFixed(2)} ms</span>
          </div>
        </div>
      `)
    }

    bench_results.innerHTML = html.join('')
    btn_bench.disabled = false
    btn_bench.textContent = 'Run Live Comparison'
  }, 20)
}

btn_bench.addEventListener('click', run_live_benchmarks)

// === Boot ===

render_compile_stats()
render_code_tab('polygon_area')
verify_current_scene()
run_live_benchmarks()
requestAnimationFrame(tick)
