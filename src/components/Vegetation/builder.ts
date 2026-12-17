/**
 * 植物と鳥の手続き生成の道具。位置・法線・頂点色（sRGB の Uint8）・風の属性 aSway をためて BufferGeometry にする。
 *
 * aSway: x = 曲げの重み（根元 0 → 先端 1）、y = はためきの重み（葉の付け根 0 → 先 1）、z = 位相（0..1）。
 */
import { BufferAttribute, BufferGeometry, Vector3 } from 'three'

/** 色の文字列（'#rrggbb'）を sRGB の 0..255 にする（three の色管理を通さない） */
export function hexToSrgb(hex: string): [number, number, number] {
  const v = Number.parseInt(hex.slice(1), 16)
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255]
}

export function mixSrgb(a: readonly number[], b: readonly number[], t: number): [number, number, number] {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]
}

export function scaleSrgb(a: readonly number[], k: number): [number, number, number] {
  return [a[0] * k, a[1] * k, a[2] * k]
}

export class GeoBuilder {
  pos: number[] = []
  nrm: number[] = []
  col: number[] = []
  sway: number[] = []
  idx: number[] = []

  get count(): number {
    return this.pos.length / 3
  }

  vert(p: Vector3, n: Vector3, c: readonly number[], sway: readonly [number, number, number]): number {
    this.pos.push(p.x, p.y, p.z)
    this.nrm.push(n.x, n.y, n.z)
    this.col.push(clamp255(c[0]), clamp255(c[1]), clamp255(c[2]))
    this.sway.push(sway[0], sway[1], sway[2])
    return this.count - 1
  }

  tri(a: number, b: number, c: number): void {
    this.idx.push(a, b, c)
  }

  quad(a: number, b: number, c: number, d: number): void {
    this.idx.push(a, b, c, a, c, d)
  }

  /** 線の上の管（points に沿う、半径 radii、sides 角）。色は根元 c0 → 先 c1。曲げの重みは swayOf(点の番号) */
  tube(points: Vector3[], radii: number[], sides: number, c0: readonly number[], c1: readonly number[], swayOf: (i: number) => number, phase = 0): void {
    const n = points.length
    const base = this.count
    const t = new Vector3()
    const a = new Vector3()
    const b = new Vector3()
    const ref = new Vector3()
    const p = new Vector3()
    const nn = new Vector3()
    for (let i = 0; i < n; i++) {
      if (i < n - 1) t.subVectors(points[i + 1], points[i])
      else t.subVectors(points[i], points[i - 1])
      t.normalize()
      ref.set(0, 1, 0)
      if (Math.abs(t.y) > 0.9) ref.set(1, 0, 0)
      a.crossVectors(t, ref).normalize()
      b.crossVectors(t, a).normalize()
      const c = mixSrgb(c0, c1, n > 1 ? i / (n - 1) : 0)
      for (let s = 0; s < sides; s++) {
        const ang = (s / sides) * Math.PI * 2
        nn.copy(a).multiplyScalar(Math.cos(ang)).addScaledVector(b, Math.sin(ang))
        p.copy(points[i]).addScaledVector(nn, radii[i])
        this.vert(p, nn, c, [swayOf(i), 0, phase])
      }
    }
    for (let i = 0; i < n - 1; i++) {
      for (let s = 0; s < sides; s++) {
        const s1 = (s + 1) % sides
        const i0 = base + i * sides + s
        const i1 = base + i * sides + s1
        const j0 = base + (i + 1) * sides + s
        const j1 = base + (i + 1) * sides + s1
        this.tri(i0, j0, j1)
        this.tri(i0, j1, i1)
      }
    }
  }

  toGeometry(): BufferGeometry {
    const g = new BufferGeometry()
    g.setAttribute('position', new BufferAttribute(new Float32Array(this.pos), 3))
    g.setAttribute('normal', new BufferAttribute(new Float32Array(this.nrm), 3))
    g.setAttribute('color', new BufferAttribute(new Uint8Array(this.col), 3, true))
    g.setAttribute('aSway', new BufferAttribute(new Float32Array(this.sway), 3))
    const n = this.count
    g.setIndex(n > 65535 ? new BufferAttribute(new Uint32Array(this.idx), 1) : new BufferAttribute(new Uint16Array(this.idx), 1))
    g.computeBoundingSphere()
    g.computeBoundingBox()
    return g
  }
}

function clamp255(v: number): number {
  return Math.max(0, Math.min(255, Math.round(v)))
}
