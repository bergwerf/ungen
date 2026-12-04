// Axis-Aligned Bounding Box
// =========================

import { Vec2 } from './vec2'

export class Rect {
  readonly x0: number
  readonly y0: number
  readonly x1: number
  readonly y1: number

  constructor(x0: number, y0: number, x1: number, y1: number) {
    this.x0 = x0
    this.y0 = y0
    this.x1 = x1
    this.y1 = y1
  }

  static around(points: Iterable<Vec2>): Rect {
    let x0 = Infinity
    let y0 = Infinity
    let x1 = -Infinity
    let y1 = -Infinity
    for (const p of points) {
      if (p.x < x0) x0 = p.x
      if (p.y < y0) y0 = p.y
      if (p.x > x1) x1 = p.x
      if (p.y > y1) y1 = p.y
    }
    return new Rect(x0, y0, x1, y1)
  }

  expand(margin: number): Rect {
    return new Rect(
      this.x0 - margin,
      this.y0 - margin,
      this.x1 + margin,
      this.y1 + margin
    )
  }

  apart(other: Rect): boolean {
    return (
      this.x1 < other.x0 ||
      other.x1 < this.x0 ||
      this.y1 < other.y0 ||
      other.y1 < this.y0
    )
  }

  width(): number {
    return this.x1 - this.x0
  }

  height(): number {
    return this.y1 - this.y0
  }
}
