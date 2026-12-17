/**
 * カニの部品の形（Spec §5.F）。どれも同じ材質（crabMaterial）で描くので、属性をそろえる:
 *
 * - position・normal
 * - color: sRGB の Uint8（srgbVertexColor が線形へ戻す）。種の色は instanceColor（sRGB）で掛ける
 * - aPart: (粗さ, AO, 模様の番号, 薄さ（透光と回り込み）)
 * - aUv: 模様の座標（殻は makeShell の uv、ほかは 0）
 *
 * 模様の番号（material.ts の分岐と同じ）:
 *   0 無地 / 1 甲（腹側はシェーダーが位置で分ける）/ 2 脚の節 / 3 はさみ / 4 角膜 / 5 眼柄 / 6 角（スナガニだけ。ほかの種は頂点を畳む）/
 *   10〜12 ヤドカリの殻（サザエ・アマオブネ・タマガイ。種ごとに別の InstancedMesh）
 *
 * 部品はすべて実寸の比で、長い軸を +X に置く（脚の節・指節・はさみ・目）。置く側が
 * makeBasis(x·L, y·w, z·w') で伸ばす（rig.ts）。甲だけは幅 1 の大きさ（置く側が幅で拡大する）。
 */
import { BufferAttribute, BufferGeometry, Float32BufferAttribute } from 'three'
import { makeShell } from '../../world/shellGeometry'

type V3 = [number, number, number]

class Builder {
  pos: number[] = []
  col: number[] = []
  part: number[] = []
  uv: number[] = []
  idx: number[] = []

  vert(p: V3, c: V3, part: readonly [number, number, number, number], uv: [number, number] = [0, 0]): number {
    this.pos.push(p[0], p[1], p[2])
    this.col.push(Math.round(c[0] * 255), Math.round(c[1] * 255), Math.round(c[2] * 255))
    this.part.push(part[0], part[1], part[2], part[3])
    this.uv.push(uv[0], uv[1])
    return this.pos.length / 3 - 1
  }

  tri(a: number, b: number, c: number): void {
    this.idx.push(a, b, c)
  }

  quad(a: number, b: number, c: number, d: number): void {
    this.idx.push(a, b, c, a, c, d)
  }

  build(): BufferGeometry {
    const g = new BufferGeometry()
    g.setAttribute('position', new Float32BufferAttribute(this.pos, 3))
    g.setAttribute('color', new BufferAttribute(new Uint8Array(this.col), 3, true))
    g.setAttribute('aPart', new Float32BufferAttribute(this.part, 4))
    g.setAttribute('aUv', new Float32BufferAttribute(this.uv, 2))
    g.setIndex(this.idx)
    g.computeVertexNormals()
    g.computeBoundingBox()
    g.computeBoundingSphere()
    return g
  }
}

const smooth = (e0: number, e1: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)))
  return t * t * (3 - 2 * t)
}
const spow = (v: number, p: number) => Math.sign(v) * Math.abs(v) ** p

/**
 * 甲（幅 1）。上は丸く盛り上がり、横は箱のように切り立ち、腹側は平ら。前の縁（+Z）は暗い帯、後ろは少し細い。
 * スナガニの比: 幅 1、長さ 0.84、背の高さ 0.25、腹側 0.17。
 */
export function makeCarapace(): BufferGeometry {
  const b = new Builder()
  const SEG = 14
  // 緯度（下から）。見える背に多く割り当てる
  const A = 0.5
  const B = 0.42
  const HT = 0.25
  const HB = 0.17
  const N = 3.4 // 超楕円の指数（角ばった四角）
  const rings: number[][] = []
  const at = (phi: number, th: number): { p: V3; c: V3; part: [number, number, number, number] } => {
    const ct = Math.cos(th)
    const st = Math.sin(th)
    let x = spow(ct, 2 / N) * A
    let z = spow(st, 2 / N) * B
    const up = phi >= 0
    const s = up ? Math.cos(phi) ** 0.32 : Math.cos(phi) ** 0.55
    x *= s
    z *= s
    // 後ろへ細く、前の縁はまっすぐ
    x *= 1 - 0.12 * smooth(0, -B, z)
    let y = up ? HT * Math.sin(phi) ** 0.85 : -HB * Math.abs(Math.sin(phi)) ** 0.9
    // 背は前へ下がる
    if (up) y *= 1 - 0.3 * smooth(0, B, z) ** 1.5
    // 目の窪み（前の左右の角）
    const orb = Math.exp(-(((Math.abs(x) - 0.33) / 0.09) ** 2) - ((z - B) / 0.08) ** 2)
    if (up) y -= 0.05 * orb
    const front = smooth(0.62 * B, 0.95 * B, z) * smooth(-0.35, -0.05, Math.sin(phi)) * smooth(0.5, 0.1, Math.sin(phi))
    const side = smooth(0.7 * A, 0.98 * A, Math.abs(x)) * smooth(0.45, 0.1, Math.abs(Math.sin(phi)))
    let c: V3 = [1, 1, 1]
    const dark = Math.min(1, front * 1.2 + side * 0.35)
    c = [c[0] * (1 - 0.62 * dark), c[1] * (1 - 0.66 * dark), c[2] * (1 - 0.7 * dark)]
    const sinp = Math.sin(phi)
    const ao = sinp < 0 ? 0.5 + 0.5 * smooth(-0.85, -0.1, sinp) : 1
    return { p: [x, y, z], c, part: [0.55, ao, 1, 0.15] }
  }
  // 極（腹の中心と背の中心）
  const bottom = at(-Math.PI / 2, 0)
  const iBottom = b.vert([0, -HB, 0], bottom.c, bottom.part)
  const PHIS = [-62, -22, 4, 24, 42, 58, 74].map((d) => (d * Math.PI) / 180)
  for (const phi of PHIS) {
    const row: number[] = []
    for (let i = 0; i < SEG; i++) {
      const th = (i / SEG) * Math.PI * 2
      const v = at(phi, th)
      row.push(b.vert(v.p, v.c, v.part))
    }
    rings.push(row)
  }
  const top = at(Math.PI / 2 - 1e-4, 0)
  const iTop = b.vert([0, HT * (1 - 0.3 * 0), 0], top.c, top.part)
  for (let i = 0; i < SEG; i++) b.tri(iBottom, rings[0][(i + 1) % SEG], rings[0][i])
  for (let j = 0; j < rings.length - 1; j++) {
    for (let i = 0; i < SEG; i++) {
      const i1 = (i + 1) % SEG
      b.quad(rings[j][i], rings[j][i1], rings[j + 1][i1], rings[j + 1][i])
    }
  }
  const last = rings[rings.length - 1]
  for (let i = 0; i < SEG; i++) b.tri(last[i], last[(i + 1) % SEG], iTop)
  return b.build()
}

/**
 * 脚の節（+X に長さ 1、断面の半径 1 の 4 角形（上下と左右に平らな面。滑らかな法線で丸い板に見える）。根元 1.0 → 先 0.8）。
 * 両端は低い蓋（関節のこぶ）。置く側が y（脚の面の中、幅）と z（薄い向き）を別に伸ばして平たい刃の形にする。
 * 16 三角形（三角形の予算: 1 匹 20 節）。
 */
export function makeSegment(): BufferGeometry {
  const b = new Builder()
  const S = 4
  const xs = [0, 1]
  const rs = [1.0, 0.8]
  const rows: number[][] = []
  for (let k = 0; k < xs.length; k++) {
    const row: number[] = []
    for (let i = 0; i < S; i++) {
      const a = (i / S) * Math.PI * 2 + Math.PI / S
      const y = Math.cos(a) * rs[k]
      const z = Math.sin(a) * rs[k]
      // 上の縁（毛の帯）を少し暗く: 模様 2 の陰影はシェーダーで行うので頂点色は白
      row.push(b.vert([xs[k], y, z], [1, 1, 1], [0.5, k === 0 ? 0.7 : 1, 2, 1], [xs[k], (i + 0.5) / S]))
    }
    rows.push(row)
  }
  for (let k = 0; k < rows.length - 1; k++) {
    for (let i = 0; i < S; i++) {
      const i1 = (i + 1) % S
      b.quad(rows[k][i], rows[k][i1], rows[k + 1][i1], rows[k + 1][i])
    }
  }
  // 関節のこぶ: 長さの数 % だけ出る低い蓋（長い円錐にすると膝が棘に見える）
  const c0 = b.vert([-0.05, 0, 0], [1, 1, 1], [0.5, 0.7, 2, 1], [0, 0.5])
  const c1 = b.vert([1.06, 0, 0], [1, 1, 1], [0.5, 0.8, 2, 1], [1, 0.5])
  for (let i = 0; i < S; i++) {
    const i1 = (i + 1) % S
    b.tri(c0, rows[0][i1], rows[0][i])
    b.tri(c1, rows[1][i], rows[1][i1])
  }
  return b.build()
}

/**
 * 指節（+X に長さ 1。根元の半径 1 の 5 角形から先の点へ細る。先は少し下へ曲がる）。先の点（1, 0, 0）が地面に触れる。
 * 先へ向かって頂点色を暗くする（種の色で、スナガニは淡い褐色、ヤドカリは黒っぽい先）。
 */
export function makeDactyl(): BufferGeometry {
  const b = new Builder()
  const S = 4
  const rows: number[][] = []
  const xs = [0, 0.55]
  const rs = [1, 0.62]
  const off = [0, -0.12]
  for (let k = 0; k < xs.length; k++) {
    const row: number[] = []
    const shade = k === 0 ? 1 : 0.72
    for (let i = 0; i < S; i++) {
      const a = (i / S) * Math.PI * 2 + Math.PI / 4
      row.push(b.vert([xs[k], Math.cos(a) * rs[k] + off[k], Math.sin(a) * rs[k]], [shade, shade * 0.97, shade * 0.93], [0.42, 1, 0, 0.6]))
    }
    rows.push(row)
  }
  for (let i = 0; i < S; i++) {
    const i1 = (i + 1) % S
    b.quad(rows[0][i], rows[0][i1], rows[1][i1], rows[1][i])
  }
  const tip = b.vert([1, 0, 0], [0.4, 0.36, 0.32], [0.35, 1, 0, 0.3])
  for (let i = 0; i < S; i++) b.tri(rows[1][i], rows[1][(i + 1) % S], tip)
  return b.build()
}

/**
 * はさみ（+X に長さ 1: 掌部 0〜0.56、指 0.56〜1）。掌部は縦に高く横に薄い（高さ 0.36、厚さ 0.2）。
 * 不動指は下の縁から、可動指は上の縁から伸び、先で合わさる（すき間を少し開ける）。指の先はピンク紫で白い先端。
 */
export function makeClaw(): BufferGeometry {
  const b = new Builder()
  const cream: V3 = [1, 1, 1]
  const tipC: V3 = [0.86, 0.62, 0.78]
  const white: V3 = [1, 0.97, 0.95]
  // 掌部: 断面 6 角形、x 方向に 4 段
  const S = 6
  const px = [0, 0.16, 0.42, 0.58]
  const ph = [0.16, 0.33, 0.35, 0.22]
  const pt = [0.12, 0.19, 0.19, 0.12]
  const rows: number[][] = []
  for (let k = 0; k < px.length; k++) {
    const row: number[] = []
    for (let i = 0; i < S; i++) {
      const a = (i / S) * Math.PI * 2
      const y = Math.cos(a) * ph[k] * 0.5
      const z = Math.sin(a) * pt[k] * 0.5
      const lower = y < 0
      row.push(b.vert([px[k], y + (lower ? 0 : 0.01), z], cream, [0.4, k === 0 ? 0.75 : 1, 3, 0.25]))
    }
    rows.push(row)
  }
  for (let k = 0; k < rows.length - 1; k++) {
    for (let i = 0; i < S; i++) {
      const i1 = (i + 1) % S
      b.quad(rows[k][i], rows[k][i1], rows[k + 1][i1], rows[k + 1][i])
    }
  }
  const back = b.vert([-0.04, 0, 0], cream, [0.4, 0.7, 3, 0.25])
  for (let i = 0; i < S; i++) b.tri(back, rows[0][(i + 1) % S], rows[0][i])
  // 指: 4 角の断面で 3 段 + 先
  const finger = (y0: number, bend: number, h0: number) => {
    const fx = [0.5, 0.7, 0.88]
    const fh = [h0, h0 * 0.72, h0 * 0.42]
    const fr: number[][] = []
    for (let k = 0; k < fx.length; k++) {
      const t = (fx[k] - 0.5) / 0.5
      const yc = y0 + bend * t * t
      const c: V3 = k === 0 ? cream : k === 1 ? [0.95, 0.85, 0.88] : tipC
      const row: number[] = []
      for (let i = 0; i < 4; i++) {
        const a = (i / 4) * Math.PI * 2 + Math.PI / 4
        row.push(b.vert([fx[k], yc + Math.cos(a) * fh[k] * 0.5, Math.sin(a) * fh[k] * 0.42], c, [0.38, 1, 3, 0.35]))
      }
      fr.push(row)
    }
    for (let k = 0; k < fr.length - 1; k++) {
      for (let i = 0; i < 4; i++) {
        const i1 = (i + 1) % 4
        b.quad(fr[k][i], fr[k][i1], fr[k + 1][i1], fr[k + 1][i])
      }
    }
    const tip = b.vert([1.0, y0 + bend * 1.1, 0], white, [0.35, 1, 3, 0.4])
    for (let i = 0; i < 4; i++) b.tri(fr[2][i], fr[2][(i + 1) % 4], tip)
  }
  finger(-0.075, 0.06, 0.12) // 不動指（下）: 先が上へ曲がる
  finger(0.085, -0.07, 0.13) // 可動指（上）: 先が下へ曲がる
  return b.build()
}

/**
 * 目（+X に長さ 1.3）。眼柄 0〜0.5（淡い色）、角膜 0.42〜0.9（暗い灰、明るい帯、粗さ 0.25）、角 0.9〜1.3（2 節の暗褐色、
 * スナガニだけ。ほかの種は頂点を (0.9, 0, 0) に畳む）。角膜は腹側（−Y）に寄せた細長い棍棒の形。
 */
export function makeEye(): BufferGeometry {
  const b = new Builder()
  const S = 5
  const stalk: number[][] = []
  const sx = [0, 0.5]
  const sr = [0.09, 0.11]
  for (let k = 0; k < 2; k++) {
    const row: number[] = []
    for (let i = 0; i < S; i++) {
      const a = (i / S) * Math.PI * 2
      row.push(b.vert([sx[k], Math.cos(a) * sr[k], Math.sin(a) * sr[k]], [1, 1, 1], [0.5, k === 0 ? 0.7 : 1, 5, 0.5]))
    }
    stalk.push(row)
  }
  for (let i = 0; i < S; i++) {
    const i1 = (i + 1) % S
    b.quad(stalk[0][i], stalk[0][i1], stalk[1][i1], stalk[1][i])
  }
  // 角膜: 楕円体の 4 段
  const cx = [0.42, 0.55, 0.76, 0.9]
  const cr = [0.115, 0.16, 0.15, 0.08]
  const cornea: number[][] = []
  for (let k = 0; k < cx.length; k++) {
    const row: number[] = []
    for (let i = 0; i < S; i++) {
      const a = (i / S) * Math.PI * 2
      // 明るい帯は 0.6〜0.7（シェーダーが aUv.x で描く）
      row.push(b.vert([cx[k], Math.cos(a) * cr[k] - 0.02, Math.sin(a) * cr[k] * 0.9], [1, 1, 1], [0.25, 1, 4, 0], [cx[k], 0]))
    }
    cornea.push(row)
  }
  for (let k = 0; k < cornea.length - 1; k++) {
    for (let i = 0; i < S; i++) {
      const i1 = (i + 1) % S
      b.quad(cornea[k][i], cornea[k][i1], cornea[k + 1][i1], cornea[k + 1][i])
    }
  }
  // 角: 2 節（4 角の断面）、少し上へ反る
  const hx = [0.88, 1.08, 1.3]
  const hr = [0.05, 0.032, 0.0]
  const hy = [-0.02, 0.0, 0.04]
  const horn: number[][] = []
  for (let k = 0; k < 2; k++) {
    const row: number[] = []
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * Math.PI * 2
      row.push(b.vert([hx[k], hy[k] + Math.cos(a) * hr[k], Math.sin(a) * hr[k]], [0.32, 0.22, 0.14], [0.45, 1, 6, 0.4]))
    }
    horn.push(row)
  }
  for (let i = 0; i < 4; i++) {
    const i1 = (i + 1) % 4
    b.quad(horn[0][i], horn[0][i1], horn[1][i1], horn[1][i])
  }
  const tip = b.vert([hx[2], hy[2], 0], [0.22, 0.15, 0.1], [0.45, 1, 6, 0.4])
  for (let i = 0; i < 4; i++) b.tri(horn[1][i], horn[1][(i + 1) % 4], tip)
  const base = b.vert([-0.03, 0, 0], [1, 1, 1], [0.5, 0.6, 5, 0.5])
  for (let i = 0; i < S; i++) b.tri(base, stalk[0][(i + 1) % S], stalk[0][i])
  return b.build()
}

/** ヤドカリの殻 1 種（0 サザエ・1 アマオブネ・2 タマガイ。模様 10〜12）。種ごとに InstancedMesh を分ける */
export const HERMIT_SHELL_KINDS = ['sazae', 'amaobune', 'tamagai'] as const

export function makeHermitShell(kind: 0 | 1 | 2, lod: 1 | 2): BufferGeometry {
  const src = makeShell(HERMIT_SHELL_KINDS[kind], 11 + kind * 7, lod)
  const P = src.getAttribute('position')
  const E = src.getAttribute('aEdge')
  const n = P.count
  const col = new Uint8Array(n * 3).fill(255)
  const part = new Float32Array(n * 4)
  for (let i = 0; i < n; i++) {
    const edge = E ? E.getX(i) : 0
    // 殻口に近い所（y が低い）は AO を下げる
    const ao = 0.55 + 0.45 * smooth(0.0, 0.35, P.getY(i))
    part.set([0.62, ao, 10 + kind + Math.min(0.4, edge * 0.4), 0], i * 4)
  }
  const g = new BufferGeometry()
  g.setAttribute('position', P)
  g.setAttribute('normal', src.getAttribute('normal'))
  g.setAttribute('color', new BufferAttribute(col, 3, true))
  g.setAttribute('aPart', new BufferAttribute(part, 4))
  g.setAttribute('aUv', src.getAttribute('uv'))
  g.setIndex(src.index)
  g.computeBoundingBox()
  g.computeBoundingSphere()
  return g
}
