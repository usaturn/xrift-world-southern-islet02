/**
 * ヤシの頂点を詰める入れ物（Spec §5.E「属性は詰める」）。
 *
 * 属性（幹と樹冠のメッシュ・葉のメッシュで共通）:
 * - position Float32 ×3
 * - normal Int8 正規化 ×3
 * - color Uint8 正規化 ×4: rgb は sRGB のバイト（`srgbVertexColor` で線形に戻す）、a は間接光だけに掛ける AO（線形）
 * - aWind Uint8 正規化 ×4: 葉に沿う s、葉片に沿う u、葉の位相、葉片の位相（0〜1 = 0〜2π）
 * - aFrond Int8 正規化 ×4: 葉の水平の向き x・z、硬さ / 2、幹の高さ H / 20
 * 種類ごとの属性:
 * - 葉（kind 'leaf'）: uv Uint8 正規化 ×2、aLat Int8 正規化 ×4（中心線から頂点への横の単位ベクトル xyz、半幅 / 0.5 m）
 * - 幹（kind 'trunk'）: uv Float32 ×2、aTrunk Float32 ×3（葉痕の環の座標、環の強さ、部位）
 *
 * 部位（aTrunk.z）: 0 幹の樹皮、1 根、2 葉鞘の繊維（靴・殻）、3 ヤシの実、4 果梗と仏炎苞、5 花の小穂
 */
import { BufferAttribute, BufferGeometry, Sphere, Vector3 } from 'three'

export type RGB = readonly [number, number, number]
export type BufKind = 'trunk' | 'leaf'

/** 頂点ごとの風の値（s, u）と、葉ごと・葉片ごとの値 */
export interface WindAttr {
  /** 葉の水平の向き（x, z） */
  fx: number
  fz: number
  /** 硬さ（葉 1、枯れ葉 1.8、地面の葉 0、実 0.2） */
  stiff: number
  /** 幹の高さ（m）。0 なら幹の曲げが無い */
  H: number
  /** 葉の位相（0〜1） */
  fph: number
  /** 葉片の位相（0〜1） */
  lph: number
}

export const NO_WIND: WindAttr = { fx: 0, fz: 0, stiff: 0, H: 0, fph: 0, lph: 0 }

/** 倍々に伸びる型付き配列 */
class Grow<T extends Float32Array | Int8Array | Uint8Array | Uint32Array> {
  a: T
  n = 0
  constructor(private readonly make: (n: number) => T) {
    this.a = make(4096)
  }
  reserve(k: number): void {
    if (this.n + k <= this.a.length) return
    let cap = this.a.length * 2
    while (cap < this.n + k) cap *= 2
    const b = this.make(cap)
    b.set(this.a.subarray(0, this.n) as never)
    this.a = b
  }
  result(): T {
    return this.a.slice(0, this.n) as T
  }
}

const f32 = (n: number) => new Float32Array(n)
const i8 = (n: number) => new Int8Array(n)
const u8 = (n: number) => new Uint8Array(n)
const sb = (v: number) => Math.round(Math.max(-1, Math.min(1, v)) * 127)
const ub = (v: number) => Math.round(Math.max(0, Math.min(1, v)) * 255)

export class Buf {
  private readonly p = new Grow(f32)
  private readonly n = new Grow(i8)
  private readonly uvF = new Grow(f32)
  private readonly uvB = new Grow(u8)
  private readonly c = new Grow(u8)
  private readonly w = new Grow(u8)
  private readonly f = new Grow(i8)
  private readonly xF = new Grow(f32)
  private readonly xB = new Grow(i8)
  private readonly idx = new Grow((k: number) => new Uint32Array(k))
  private nv = 0

  constructor(readonly kind: BufKind) {}

  get count(): number {
    return this.nv
  }

  get triangles(): number {
    return this.idx.n / 3
  }

  /**
   * 頂点を 1 つ足して番号を返す。extra は葉なら (横 x, 横 y, 横 z, 半幅 m)、幹なら (環の座標, 環の強さ, 部位, 未使用)
   */
  vert(
    px: number,
    py: number,
    pz: number,
    nx: number,
    ny: number,
    nz: number,
    u: number,
    v: number,
    col: RGB,
    ao: number,
    s: number,
    uu: number,
    wa: WindAttr,
    e0: number,
    e1: number,
    e2: number,
    e3: number,
  ): number {
    const P = this.p
    P.reserve(3)
    P.a[P.n++] = px
    P.a[P.n++] = py
    P.a[P.n++] = pz
    const l = Math.hypot(nx, ny, nz) || 1
    const N = this.n
    N.reserve(3)
    N.a[N.n++] = sb(nx / l)
    N.a[N.n++] = sb(ny / l)
    N.a[N.n++] = sb(nz / l)
    if (this.kind === 'leaf') {
      const U = this.uvB
      U.reserve(2)
      U.a[U.n++] = ub(u)
      U.a[U.n++] = ub(v)
      const X = this.xB
      X.reserve(4)
      X.a[X.n++] = sb(e0)
      X.a[X.n++] = sb(e1)
      X.a[X.n++] = sb(e2)
      X.a[X.n++] = sb(e3 / 0.5)
    } else {
      const U = this.uvF
      U.reserve(2)
      U.a[U.n++] = u
      U.a[U.n++] = v
      const X = this.xF
      X.reserve(3)
      X.a[X.n++] = e0
      X.a[X.n++] = e1
      X.a[X.n++] = e2
    }
    const C = this.c
    C.reserve(4)
    C.a[C.n++] = ub(col[0])
    C.a[C.n++] = ub(col[1])
    C.a[C.n++] = ub(col[2])
    C.a[C.n++] = ub(ao)
    const W = this.w
    W.reserve(4)
    W.a[W.n++] = ub(s)
    W.a[W.n++] = ub(uu)
    W.a[W.n++] = ub(wa.fph)
    W.a[W.n++] = ub(wa.lph)
    const F = this.f
    F.reserve(4)
    F.a[F.n++] = sb(wa.fx)
    F.a[F.n++] = sb(wa.fz)
    F.a[F.n++] = sb(wa.stiff * 0.5)
    F.a[F.n++] = sb(wa.H / 20)
    return this.nv++
  }

  vertV(p: Vector3, n: Vector3, u: number, v: number, col: RGB, ao: number, s: number, uu: number, wa: WindAttr, e0 = 0, e1 = 0, e2 = 0, e3 = 0): number {
    return this.vert(p.x, p.y, p.z, n.x, n.y, n.z, u, v, col, ao, s, uu, wa, e0, e1, e2, e3)
  }

  tri(a: number, b: number, c: number): void {
    const I = this.idx
    I.reserve(3)
    I.a[I.n++] = a
    I.a[I.n++] = b
    I.a[I.n++] = c
  }

  /** a b が下の辺、c d が上の辺（a→b と a→c の外積の向きが表） */
  quad(a: number, b: number, c: number, d: number): void {
    this.tri(a, b, c)
    this.tri(b, d, c)
  }

  geometry(sphereMargin = 1.5): BufferGeometry {
    const g = new BufferGeometry()
    g.setAttribute('position', new BufferAttribute(this.p.result(), 3))
    g.setAttribute('normal', new BufferAttribute(this.n.result(), 3, true))
    if (this.kind === 'leaf') g.setAttribute('uv', new BufferAttribute(this.uvB.result(), 2, true))
    else g.setAttribute('uv', new BufferAttribute(this.uvF.result(), 2))
    g.setAttribute('color', new BufferAttribute(this.c.result(), 4, true))
    g.setAttribute('aWind', new BufferAttribute(this.w.result(), 4, true))
    g.setAttribute('aFrond', new BufferAttribute(this.f.result(), 4, true))
    if (this.kind === 'leaf') g.setAttribute('aLat', new BufferAttribute(this.xB.result(), 4, true))
    else g.setAttribute('aTrunk', new BufferAttribute(this.xF.result(), 3))
    const idx = this.idx.result()
    g.setIndex(new BufferAttribute(this.nv > 65535 ? idx : Uint16Array.from(idx), 1))
    g.computeBoundingSphere()
    const bs = g.boundingSphere ?? new Sphere(new Vector3(), 0)
    bs.radius += sphereMargin
    g.boundingSphere = bs
    return g
  }
}

// ---------------------------------------------------------------- sRGB の色の小さな道具

export function hex(h: string): RGB {
  const v = parseInt(h.slice(1), 16)
  return [((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255]
}

export function mixRGB(a: RGB, b: RGB, t: number): RGB {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]
}

export function scaleRGB(a: RGB, k: number): RGB {
  return [Math.min(1, a[0] * k), Math.min(1, a[1] * k), Math.min(1, a[2] * k)]
}

/** sRGB の色の色相・彩度・明度を少し変える */
export function jitterHSL(c: RGB, dh: number, ks: number, kl: number): RGB {
  const [r, g, b] = c
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  let h = 0
  let s = 0
  const l = (max + min) / 2
  if (max !== min) {
    const d = max - min
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0)
    else if (max === g) h = (b - r) / d + 2
    else h = (r - g) / d + 4
    h /= 6
  }
  h = (((h + dh) % 1) + 1) % 1
  s = Math.min(1, s * ks)
  const L = Math.min(1, l * kl)
  if (s === 0) return [L, L, L]
  const q = L < 0.5 ? L * (1 + s) : L + s - L * s
  const p = 2 * L - q
  const f = (t: number) => {
    let x = t
    if (x < 0) x += 1
    if (x > 1) x -= 1
    if (x < 1 / 6) return p + (q - p) * 6 * x
    if (x < 1 / 2) return q
    if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6
    return p
  }
  return [f(h + 1 / 3), f(h), f(h - 1 / 3)]
}
