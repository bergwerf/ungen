# Design Specification

## Overview

`ungen` is a conservative, build-time AST optimizer for TypeScript that
inlines structured `function*` generators and small iterator consumers into
fused imperative loops. It preserves standard TypeScript syntax, lazy
evaluation, early exit, and exact JavaScript semantics while eliminating
coroutine frame allocation, iterator object creation, `{ value, done }`
boxing, and intermediate tuple allocations.

## Core Principles

1. **Zero syntax or runtime dependency:** Source code uses ordinary
   `function*`, `yield`, `yield*`, and `for...of`.
2. **Conservative fallback:** Whenever static analysis cannot prove an
   inlining rewrite is semantics-preserving, the original call is left
   untouched and executes through the runtime generator unchanged.
3. **General mechanism:** Any statically resolved `function*` or small
   consumer function matching the safe subset is eligible — no hardcoded
   library names.
4. **Differential verification:** Every test and benchmark executes both
   untransformed and transformed code and verifies identical results.

## Directives

Optimization can be disabled locally via standard comments:

- `// ungen-disable-file` at the top of a file skips the entire file.
- `// ungen-disable-next-line` skips the immediately following statement or
  declaration.
- `// ungen-disable` ... `// ungen-enable` disables optimization for a
  range of statements within a block (or for a single block/declaration when
  attached directly as a leading comment).

Block comment forms (`/* ungen-disable */`, `/* ungen-enable */`,
`/* ungen-disable-next-line */`, `/* ungen-disable-file */`) are also
supported.

## Safe Inlinable Subset

### Generators (`function*`)

A generator `G(p1, ..., pk)` is inlined into a consumer `for...of` loop when:

1. **Statically resolved:** Callee resolves to a single `function*`
   declaration, function expression, or local generator binding.
2. **Non-escaping consumer:** Consumed directly by `for...of`, an inlinable
   consumer, `[...G(...)]`, `yield* G(...)`, or a single-use local `const`
   binding feeding one of the above.
3. **Statement-position yields only:** Every `yield` and `yield*` inside `G`
   is an `ExpressionStatement` (never inside a larger expression).
4. **No `try` block enclosing `yield`:** Neither `try/catch` nor
   `try/finally` wraps any `yield` or `yield*` inside `G`.
5. **Non-recursive:** Not already active on the current inline call stack,
   bounded by `max_inline_depth`.
6. **Clean scope:** No `var`, `this`, `arguments`, `eval`, or `with`.
7. **Cross-module hygiene:** All free value references in `G` are globals,
   inlined calls, or exported bindings that can be imported safely.
8. **Code-size budget:** `yield_count === 1` or
   `yield_count * body_size <= max_duplication`.

### Consumers and Wrappers

A non-generator function `F(a, ...)` is inlinable as a consumer when:

- It is statically resolved, small, non-recursive, and free of `var`, `this`,
  `arguments`, `eval`, and `with`.
- Either it is a single-`return` pass-through wrapper (`cycle(a) =>
  steps(a, true)`), or at least one argument is an inlinable generator
  expression consumed via `for...of` without escaping.

## Transformation Pipeline

The transformer runs to a bounded fixed point over each source file:

1. **Single-use generator binding propagation:** Fold single-use local
   `const g = gen(...)` bindings into their direct consumer when intervening
   statements are pure.
2. **Consumer normalization:** Lower `[...G(...)]` spreads, inline pass-
   through wrappers, and inline small consumers into IIFEs (unwrapping
   tail-position `return (() => { ... })()`).
3. **Generator inlining:** Alpha-rename `G`'s bindings and labels, bind
   arguments once left-to-right (handling defaults and rest parameters),
   rewrite `return` to `break _gN`, expand `yield* sub` to `for (const _y
   of sub)`, and splice the consumer loop body at each `yield` (mapping
   targeted `break` to `break _gN` and targeted `continue` to `break _sN`).
4. **Callback beta-reduction:** Inline known arrow/function callbacks passed
   to generators and consumers (such as `map`, `filter`, `reduce`, and
   `choose2_while`), and unwrap `for...of` over small pure array literals
   (such as `concat([g1, g2])`).
5. **Local simplifications:**
   - Tuple destructuring elimination (`const [a, b] = [e1, e2]` and
     conditional tuple pairs `cond ? [a, b] : [c, d]`).
   - Safe copy propagation for immutable `const` aliases and literals.
   - Constant branch pruning (`if (true)`, `if (false)`, `&&`/`||`
     short-circuit simplification).
   - Unused label and redundant block cleanup.
   - Typed array `for...of` lowering (`for (const x of arr)` -> indexed
     `for` loop when TypeScript proves `arr` is an array or tuple).
