# ungen

Conservative build-time generator inlining for TypeScript and JavaScript.

`ungen` transforms composable `function*` generators and small iterator
consumers into fused imperative loops at compile time. Source code remains
standard TypeScript with lazy evaluation and early exit, while eliminating
coroutine frame allocation, iterator objects, `{ value, done }` boxing, and
intermediate tuple arrays.

## Example

Input TypeScript:

```ts
export function area(v: readonly Vec2[]): number {
  return it.sum(it.map(it.cycle(v), ([u, w]) => u.cross(w))) / 2
}
```

Emitted JavaScript after `ungen`:

```js
export function area(v) {
  return (() => {
    let _y = 0
    let _has_first = false
    let _first
    let _prev
    for (let _i = 0; _i < v.length; _i++) {
      const _y2 = v[_i]
      if (_has_first) {
        _y = _y + _prev.cross(_y2)
      } else {
        _first = _y2
        _has_first = true
      }
      _prev = _y2
    }
    if (_has_first) {
      _y = _y + _prev.cross(_first)
    }
    return _y
  })() / 2
}
```

## Measured Speedups (Node v24 / V8)

Measured via `pnpm bench` (all checksums verified bit-identical):

| Benchmark | Unoptimized | `ungen` | Hand Loop | Speedup |
|---|---:|---:|---:|---:|
| `polygon.area` (180k calls) | 63.74 ms | 4.97 ms | 3.39 ms | 12.8× |
| `polygon.convex` (3-deep `cycle`, 72k) | 57.30 ms | 5.30 ms | - | 10.8× |
| `overlapping_pairs` (320 boxes × 400) | 90.36 ms | 25.71 ms | - | 3.5× |
| `ring_alternating` (4-stage, 120k) | 63.30 ms | 1.32 ms | 1.28 ms | 48.1× |
| `eval_product` (`flat_map` + `fn*`, 12k) | 32.74 ms | 10.49 ms | - | 3.1× |
| `bounds_of_scene` (`concat` × 1500) | 34.55 ms | 4.71 ms | - | 7.3× |

## Usage

### TypeScript Compiler API

```ts
import * as ungen from 'ungen'

const result = ungen.transform_source(code)
// Or attach to an existing ts.Program:
// program.emit(sf, write, undefined, false, {
//   before: [ungen.create_transformer(program)]
// })
```

### Vite Plugin

```ts
import { defineConfig } from 'vite'
import { ungen_plugin } from 'ungen/vite'

export default defineConfig({
  plugins: [ungen_plugin()]
})
```

### Disabling Optimization Locally

Use standard comments to opt out of optimization at any granularity:

```ts
// ungen-disable-file

// ungen-disable-next-line
for (const x of range(100)) { ... }

// ungen-disable
export function unoptimized_baseline(v: readonly Vec2[]): number {
  return it.sum(it.map(it.cycle(v), ([u, w]) => u.cross(w))) / 2
}
// ungen-enable
```

Functions declared inside a disabled region are neither transformed nor
inlined into callers.

## Project Structure

- `src/` — Core optimizer (`index.ts`, `analyze.ts`, `inline.ts`,
  `simplify.ts`) and Vite plugin (`vite.ts`), with TypeScript Compiler API
  plumbing isolated in `src/ts/` (`ast.ts`, `symbol.ts`, `directive.ts`).
- `example/` — Reusable iterable, array, ordering, and 2D computational
  geometry corpus.
- `test/` — Differential test harness, unit tests, corpus golden checks,
  correctness hazard tests, and a 120-seed differential fuzzer.
- `bench/` — Node V8 benchmark suite comparing unoptimized generators,
  `ungen`-optimized output, and hand-written loops.
- `demo/` — Interactive Vite web application comparing live optimized vs.
  `// ungen-disable` performance with real-time 2D geometry visualization
  and a compiled-output inspector.
- `doc/design.md` — Formal specification of the safe inlinable subset and
  transformation passes.

## Commands

```bash
pnpm install       # Install dependencies
pnpm typecheck     # Strict TypeScript type-checking
pnpm test          # Run unit, corpus, edge, and 120-seed differential fuzz tests
pnpm bench         # Run Node V8 benchmark suite
pnpm demo          # Start interactive Vite demo server
pnpm demo:build    # Build production Vite demo bundle
```
