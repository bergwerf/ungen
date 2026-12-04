// Transformer Options and Diagnostics
// ===================================

// === Types ===

export interface Transform_Options {
  readonly max_inline_depth?: number
  readonly max_duplication?: number
  readonly max_consumer_nodes?: number
  readonly max_fixed_point_iters?: number
  readonly lower_array_for_of?: boolean
  readonly unroll_array_literals?: boolean
  readonly inline_single_use_generators?: boolean
  readonly record_stats?: boolean
}

export interface Resolved_Options {
  readonly max_inline_depth: number
  readonly max_duplication: number
  readonly max_consumer_nodes: number
  readonly max_fixed_point_iters: number
  readonly lower_array_for_of: boolean
  readonly unroll_array_literals: boolean
  readonly inline_single_use_generators: boolean
  readonly record_stats: boolean
}

export interface Site_Event {
  readonly kind: 'inlined' | 'skipped'
  readonly category: 'generator' | 'consumer' | 'wrapper' | 'spread' | 'array_loop'
  readonly name: string
  readonly reason?: string
}

export interface Transform_Stats {
  generators_inlined: number
  consumers_inlined: number
  wrappers_inlined: number
  spreads_lowered: number
  callbacks_inlined: number
  tuples_eliminated: number
  array_loops_lowered: number
  sites_skipped: number
  events: Site_Event[]
}

// === Defaults ===

export const default_options: Resolved_Options = {
  max_inline_depth: 10,
  max_duplication: 512,
  max_consumer_nodes: 140,
  max_fixed_point_iters: 16,
  lower_array_for_of: true,
  unroll_array_literals: true,
  inline_single_use_generators: true,
  record_stats: false
}

export const resolve_options = (
  options?: Transform_Options
): Resolved_Options => ({
  ...default_options,
  ...options
})

export const create_stats = (): Transform_Stats => ({
  generators_inlined: 0,
  consumers_inlined: 0,
  wrappers_inlined: 0,
  spreads_lowered: 0,
  callbacks_inlined: 0,
  tuples_eliminated: 0,
  array_loops_lowered: 0,
  sites_skipped: 0,
  events: []
})
