// 2D Vector
// =========

export class Vec2 {
  readonly x: number
  readonly y: number

  constructor(x: number, y: number) {
    this.x = x
    this.y = y
  }

  plus(v: Vec2): Vec2 {
    return new Vec2(this.x + v.x, this.y + v.y)
  }

  minus(v: Vec2): Vec2 {
    return new Vec2(this.x - v.x, this.y - v.y)
  }

  times(s: number): Vec2 {
    return new Vec2(this.x * s, this.y * s)
  }

  to(v: Vec2): Vec2 {
    return new Vec2(v.x - this.x, v.y - this.y)
  }

  dot(v: Vec2): number {
    return this.x * v.x + this.y * v.y
  }

  cross(v: Vec2): number {
    return this.x * v.y - this.y * v.x
  }

  len_sq(): number {
    return this.x * this.x + this.y * this.y
  }

  len(): number {
    return Math.hypot(this.x, this.y)
  }

  dist_sq(v: Vec2): number {
    const dx = this.x - v.x
    const dy = this.y - v.y
    return dx * dx + dy * dy
  }
}
