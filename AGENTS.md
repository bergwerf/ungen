# Coding Conventions and Principles

## Project Conventions

- **One taxonomy everywhere:** Once a rename, merge, or split is agreed,
  update code, folders, docs, and tools together so each concept has one name
  everywhere.
- **File and folder naming:** Use `snake_case` for file names; keep dashes in
  dates (`2025-05-26`). Name directories in the singular (`doc`, `test`,
  `bench`, `demo`). Keep `README.md` uppercase.
- **Language and formatting:** Use American English spelling (`color`,
  `center`, `gray`) in code, interfaces, and documentation. Write
  documentation in Markdown wrapped at 80 columns.
- **Package manager:** Use `pnpm`, never `npm`, in commands, scripts, docs,
  and lockfiles.
- **Cross-browser support:** Ensure web code and demos work across modern
  browsers (Firefox and Chromium). Verify browser support before using newer
  web platform features.

## TypeScript Style

- Two-space indentation, single quotes, no semicolons, lines up to 80 columns.
- Use `const` by default, `let` where reassignment is needed, never `var`.
- Prefer `interface` for object types.
- Naming:
  - `snake_case` for values, variables, functions, fields, and files.
  - `Capitalized_Snake_Case` for types, interfaces, classes, and components
    (e.g., `Transform_Options`).
  - Preserve external/foreign naming conventions when interfacing with third-
    party APIs.
- Functions:
  - Use a `const` arrow function for single-expression pure functions.
  - Use a `function` declaration for top-level functions with a block body.
- File organization:
  - Mark sections with `// === Section Name ===`.
  - Place types and interfaces at the top, primary algorithms next, and
    implementation details and helpers last.
- Imports:
  - Prefer namespace imports (`import * as util from './util'`) when module
    names are generic or many exports are used; import distinctive names
    directly when clearer.

## Architecture and Design Principles

Code is a knowledge base written in a formal language: organize it so every
concept can be found, read on its own, and changed in one place.

### Factoring

- **Separation of concerns:** Give each module one clear responsibility and
  let responsibilities decide where new functionality belongs.
- **Isolation:** Hide changeable decisions behind narrow module interfaces so
  each module knows as little as possible about others.
- **Layering:** Arrange modules in acyclic layers pointing strictly toward
  more general foundations.
- **Generalization:** Look for the general mechanism behind special cases,
  abstracting only as far as it buys real simplicity and clarity.
- **Simplicity first:** Write the simplest correct implementation first; add
  complexity only when justified by measured evidence.

### Naming and Taxonomy

- **Established terms:** Prefer standard terminology from the domain
  literature over ad-hoc or clever names.
- **Local vocabulary:** Rely on module namespaces for context so local names
  stay short, distinct, and easy to read aloud.
- **Evolving taxonomy:** Rebalance and split modules cleanly as the codebase
  grows.

### Data Models and Types

- **Define scope:** Keep each data model focused on explicit responsibilities.
- **Strict types:** Use unions and narrow types so invalid states are
  unrepresentable.
- **Simplest form:** Choose the simplest structure that carries the domain
  meaning, and use neutral data representations at module boundaries.

### Literate and Reliable Code

- **Schema-driven:** Define types and module contracts before implementing
  behavior.
- **Readable algorithms:** Factor non-trivial algorithms into named
  subroutines so the top-level logic reads like a specification.
- **Stateless helpers:** Keep lower-level utilities pure and stateless; push
  mutable state to the highest layer that requires it.
- **Total functions:** Handle all valid inputs without unexpected throws;
  validate untrusted inputs at boundaries.
- **Intentional comments:** Comment to explain *why* (invariants, trade-offs,
  literature references, known limitations), not *what*. Remove dead code and
  obsolete alternatives rather than commenting them out.
