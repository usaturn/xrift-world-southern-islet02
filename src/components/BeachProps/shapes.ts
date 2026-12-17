/**
 * 浜の小物の形（Spec §5.G）。すべて局所の座標で実寸（m）。種子で形を変える。
 *
 * - サンゴ片: 先細りの枝の管（折れた端は蓋、小さな枝の根元を 1〜2 本）
 * - 海藻（ホンダワラ類）: 地面に沿う細い帯 12〜16 本と気胞（局所の y は地面からの高さ）
 * - ヤシの殻の半分・軽石・モモタマナとゴバンノアシの実・仏炎苞・ロープ
 * - ヤシの実（3 稜の楕円体、割れた実は殻の半分 2 つ）
 * - シーグラス・ガンガゼ
 */
import { mulberry32, type Rng } from '../../world/rng'
import { vnoise2 } from '../../world/noise'
import { gridSurface, newPart, tube, vert, type Part } from './part'

/** 部品の小分類（材質の分岐。debris 材質の aSub） */
export const SUB = {
  coral: 0,
  huskOuter: 1,
  huskInner: 2,
  pumice: 3,
  fruitT: 4,
  fruitB: 5,
  spathe: 6,
  rope: 7,
  coconut: 8,
  coconutInner: 9,
  seaweedStem: 10,
  seaweedBladder: 11,
  urchinBody: 12,
  urchinSpine: 13,
  seaGlass: 14,
  sand: 15,
  cork: 16,
  paper: 17,
  twine: 18,
  net: 19,
  barnacleStalk: 20,
  barnaclePlate: 21,
  husk: 1,
} as const

function rngOf(seed: number): Rng {
  return mulberry32((seed * 2654435761) >>> 0)
}

function n1(x: number, s: number): number {
  return vnoise2(x, s * 7.31 + 1.7) * 2 - 1
}

// ---------------------------------------------------------------- サンゴ片

/** 長さ size（m）の枝のサンゴ片。x が長い軸、y は上 */
export function coralPiece(seed: number, size: number, detail: number): Part {
  const r = rngOf(seed)
  const p = newPart()
  const nr = detail > 0 ? 7 : 5
  const segs = detail > 0 ? 6 : 4
  const r0 = size * (0.07 + 0.04 * r())
  const bend = (r() * 2 - 1) * 0.25
  const path: Array<[number, number, number]> = []
  for (let i = 0; i <= segs; i++) {
    const t = i / segs
    const x = (t - 0.5) * size
    path.push([x, Math.sin(t * Math.PI) * bend * size * 0.15, Math.sin(t * 2.2 + seed) * bend * size * 0.2])
  }
  const taper = 0.55 + 0.3 * r()
  tube(p, path, (t, a) => r0 * (1 - (1 - taper) * t) * (1 + 0.08 * Math.sin(a * 3 + t * 9 + seed)), nr, { sub: SUB.coral })
  // 枝の根元（折れた短い枝）
  const nb = 1 + Math.floor(r() * 2)
  for (let b = 0; b < nb; b++) {
    const t = 0.25 + 0.5 * r()
    const i = Math.round(t * segs)
    const o = path[i]
    const a = (r() * 2 - 1) * Math.PI
    const len = size * (0.12 + 0.2 * r())
    const dir: [number, number, number] = [0.5 * (r() - 0.5), Math.sin(a) * 0.8, Math.cos(a) * 0.8]
    const l = Math.hypot(...dir)
    const bp: Array<[number, number, number]> = [
      [o[0], o[1], o[2]],
      [o[0] + (dir[0] / l) * len * 0.5, o[1] + (dir[1] / l) * len * 0.5, o[2] + (dir[2] / l) * len * 0.5],
      [o[0] + (dir[0] / l) * len, o[1] + (dir[1] / l) * len, o[2] + (dir[2] / l) * len],
    ]
    tube(p, bp, (tt) => r0 * 0.6 * (1 - 0.35 * tt), detail > 0 ? 5 : 4, { sub: SUB.coral })
  }
  return p
}

// ---------------------------------------------------------------- 海藻

/**
 * ホンダワラ類の塊（直径 size）。局所の y は地面からの高さ。帯（茎と葉）と気胞。
 * 頂点色は帯ごとの色（線形）。
 */
export function seaweedClump(seed: number, size: number, detail: number): Part {
  const r = rngOf(seed)
  const p = newPart()
  // ホンダワラ類の打ち上げ: 枝分かれした茎に、細い葉（2〜4 cm、披針形）と小さな気胞がからまった平たい塊
  const strands = detail > 0 ? 16 : 10
  const segs = detail > 0 ? 5 : 4
  const leaves = detail > 0 ? 6 : 3
  const R = size * 0.5
  const bladders: Array<[number, number, number, number]> = []
  const leafQuad = (x: number, y: number, z: number, dir: number, len: number, wid: number, col: readonly number[], lift: number) => {
    // 葉: 付け根・左・先・右の 4 点（2 三角形）。先を少し持ち上げる
    const cx = Math.cos(dir)
    const cz = Math.sin(dir)
    const a = vert(p, x, y, z, 0, 1, 0, 0, 0, SUB.seaweedStem, col)
    const l = vert(p, x + cx * len * 0.45 - cz * wid, y + lift * 0.5, z + cz * len * 0.45 + cx * wid, 0, 1, 0, 0, 0.5, SUB.seaweedStem, col)
    const t = vert(p, x + cx * len, y + lift, z + cz * len, 0, 1, 0, 0.5, 1, SUB.seaweedStem, col)
    const rr = vert(p, x + cx * len * 0.45 + cz * wid, y + lift * 0.5, z + cz * len * 0.45 - cx * wid, 0, 1, 0, 1, 0.5, SUB.seaweedStem, col)
    p.idx.push(a, l, t, a, t, rr)
  }
  for (let s = 0; s < strands; s++) {
    // HSL(0.1, 0.45, 0.06〜0.15) の暗い褐色（線形）
    const L = 0.06 + 0.09 * r()
    const col = hslLinear(0.08 + 0.05 * r(), 0.45 + 0.15 * r(), L)
    const a0 = r() * Math.PI * 2
    const rad = R * 0.55 * Math.sqrt(r())
    let x = Math.cos(a0) * rad
    let z = Math.sin(a0) * rad
    let dir = a0 + Math.PI + (r() * 2 - 1) * 1.2
    const len = size * (0.25 + 0.3 * r())
    const step = len / segs
    const width = 0.0012 + 0.0008 * r()
    const pts: Array<[number, number, number]> = []
    for (let i = 0; i <= segs; i++) {
      // 塊の中ほどが厚く盛り上がる（重なった層）
      const d = Math.min(1, Math.hypot(x, z) / R)
      const y = 0.003 + 0.03 * (1 - d * d) * (0.5 + 0.5 * r())
      pts.push([x, y, z])
      dir += (r() * 2 - 1) * 1.1
      x += Math.cos(dir) * step
      z += Math.sin(dir) * step
      // 塊の外へ出過ぎない
      const dd = Math.hypot(x, z)
      if (dd > R) {
        x *= R / dd
        z *= R / dd
        dir += Math.PI * 0.7
      }
    }
    // 茎（細い帯）
    const base = p.pos.length / 3
    for (let i = 0; i <= segs; i++) {
      const q = pts[i]
      const qn = pts[Math.min(segs, i + 1)]
      const qp = pts[Math.max(0, i - 1)]
      let tx = qn[0] - qp[0]
      let tz = qn[2] - qp[2]
      const tl = Math.hypot(tx, tz) || 1
      tx /= tl
      tz /= tl
      vert(p, q[0] - tz * width, q[1], q[2] + tx * width, 0, 1, 0, 0, i / segs, SUB.seaweedStem, col)
      vert(p, q[0] + tz * width, q[1], q[2] - tx * width, 0, 1, 0, 1, i / segs, SUB.seaweedStem, col)
    }
    for (let i = 0; i < segs; i++) {
      const a = base + i * 2
      p.idx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3)
    }
    // 葉と気胞（茎に沿って交互に）
    for (let k = 0; k < leaves; k++) {
      const t = (k + 0.5) / leaves
      const fi = t * segs
      const i0 = Math.floor(fi)
      const q = pts[i0]
      const qn = pts[Math.min(segs, i0 + 1)]
      const f = fi - i0
      const x0 = q[0] + (qn[0] - q[0]) * f
      const y0 = q[1] + (qn[1] - q[1]) * f
      const z0 = q[2] + (qn[2] - q[2]) * f
      const sd = Math.atan2(qn[2] - q[2], qn[0] - q[0]) + (k % 2 ? 1 : -1) * (0.5 + 0.6 * r())
      const lcol = hslLinear(0.1 + 0.04 * r(), 0.5, L * (0.9 + 0.5 * r()))
      leafQuad(x0, y0 + 0.001, z0, sd, 0.02 + 0.022 * r(), 0.0035 + 0.002 * r(), lcol, 0.003 * r())
      if (r() < 0.5) bladders.push([x0 + Math.cos(sd + 1.5) * 0.006, y0 + 0.002, z0 + Math.sin(sd + 1.5) * 0.006, 0.0022 + 0.0018 * r()])
    }
  }
  // 最も低い点を地面へ（塊の外へ伸びる茎が無いと全体が浮く）
  let minY = Infinity
  for (let i = 1; i < p.pos.length; i += 3) minY = Math.min(minY, p.pos[i])
  for (let i = 1; i < p.pos.length; i += 3) p.pos[i] -= minY - 0.0005
  // 気胞（小さな球）
  const maxB = detail > 0 ? 18 : 0
  for (let b = 0; b < Math.min(maxB, bladders.length); b++) {
    const [bx, by, bz, br] = bladders[b]
    const col = hslLinear(0.09, 0.5, 0.1 + 0.06 * r())
    sphere(p, bx, Math.max(br * 0.9, by - minY + br * 0.6), bz, br, br * 0.9, br, 4, 2, SUB.seaweedBladder, col)
  }
  return p
}

/** HSL → 線形の RGB */
export function hslLinear(h: number, s: number, l: number): [number, number, number] {
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s
  const pp = 2 * l - q
  const f = (t: number) => {
    let tt = t
    if (tt < 0) tt += 1
    if (tt > 1) tt -= 1
    if (tt < 1 / 6) return pp + (q - pp) * 6 * tt
    if (tt < 1 / 2) return q
    if (tt < 2 / 3) return pp + (q - pp) * (2 / 3 - tt) * 6
    return pp
  }
  const lin = (c: number) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4))
  return [lin(f(h + 1 / 3)), lin(f(h)), lin(f(h - 1 / 3))]
}

export function srgbHex(hex: number): [number, number, number] {
  const lin = (c: number) => {
    const v = c / 255
    return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)
  }
  return [lin((hex >> 16) & 255), lin((hex >> 8) & 255), lin(hex & 255)]
}

/** 楕円体（中心、半径 rx・ry・rz、経度 nu × 緯度 nv）。f で半径に凹凸を足す */
export function sphere(
  p: Part,
  cx: number,
  cy: number,
  cz: number,
  rx: number,
  ry: number,
  rz: number,
  nu: number,
  nv: number,
  sub: number,
  col: readonly number[],
  f?: (u: number, v: number) => number,
): void {
  gridSurface(
    p,
    nu,
    nv,
    true,
    (u, v) => {
      const th = u * Math.PI * 2
      const ph = v * Math.PI
      const k = f ? f(u, v) : 1
      return [cx + Math.cos(th) * Math.sin(ph) * rx * k, cy - Math.cos(ph) * ry * k, cz + Math.sin(th) * Math.sin(ph) * rz * k]
    },
    { sub, col: () => col },
  )
}

// ---------------------------------------------------------------- 漂着物

/**
 * ヤシの殻の半分（長さ size）。外は滑らかな繊維、内は繊維の面、縁に厚み。凸が +Y（伏せた姿勢）。
 */
export function huskHalf(seed: number, size: number, detail: number, outerCol: readonly number[], innerCol: readonly number[]): Part {
  const r = rngOf(seed)
  const p = newPart()
  const nu = detail > 0 ? 14 : 9
  const nv = detail > 0 ? 6 : 4
  const L = size * 0.5
  const W = size * (0.3 + 0.05 * r())
  const Hh = size * (0.3 + 0.05 * r())
  const th = size * (0.1 + 0.03 * r())
  const ns = seed * 0.013
  // u: 周（0..1）、v: 頂から縁（0..1）。3 稜
  const outer = (u: number, v: number, k: number): [number, number, number] => {
    const a = u * Math.PI * 2
    const ph = v * Math.PI * 0.5
    const ridge = 1 + 0.11 * Math.pow(Math.abs(Math.cos(a * 1.5)), 3) + 0.1 * n1(u * 4 + v * 2, ns) + 0.04 * n1(u * 11 + v * 7, ns + 9)
    // 一方の端（花の側）を尖らせる
    const tip = 1 + 0.22 * Math.pow(Math.max(0, Math.cos(a)), 4) * Math.sin(ph) - 0.12 * Math.max(0, -Math.cos(a)) * Math.sin(ph)
    // 割れた縁: ぎざぎざに上下し、繊維がほつれる
    const rim = v > 0.85 ? (0.05 * n1(u * 19, ns + 3) + 0.03 * n1(u * 53, ns + 5)) * ((v - 0.85) / 0.15) : 0
    return [Math.cos(a) * Math.sin(ph) * L * ridge * tip * k, (Math.cos(ph) * Hh - rim * size) * k, Math.sin(a) * Math.sin(ph) * W * ridge * k]
  }
  gridSurface(p, nu, nv, true, (u, v) => outer(u, v, 1), { sub: SUB.huskOuter, col: () => outerCol, pat: (u, v) => [u * size * 3, v * size] })
  const ki = 1 - th / Math.min(L, Hh)
  gridSurface(p, nu, nv, true, (u, v) => {
    const q = outer(u, v, 1)
    return [q[0] * ki, q[1] * ki - th * 0.3, q[2] * ki]
  }, { sub: SUB.huskInner, col: () => innerCol, flip: true, pat: (u, v) => [u * size * 3, v * size] })
  // 縁の帯
  const base = p.pos.length / 3
  for (let i = 0; i <= nu; i++) {
    const u = i / nu
    const o = outer(u, 1, 1)
    const iq = outer(u, 1, 1)
    const a = u * Math.PI * 2
    vert(p, o[0], o[1], o[2], 0, -1, 0, u * size * 3, 0, SUB.huskInner, innerCol, [1, 0])
    vert(p, iq[0] * ki, iq[1] * ki - th * 0.3, iq[2] * ki, Math.cos(a) * 0.2, -1, Math.sin(a) * 0.2, u * size * 3, th, SUB.huskInner, innerCol, [1, 0])
  }
  for (let i = 0; i < nu; i++) {
    const a = base + i * 2
    p.idx.push(a, a + 1, a + 2, a + 2, a + 1, a + 3)
  }
  return p
}

/** 軽石（直径 size）。凹凸のある丸い塊 */
export function pumice(seed: number, size: number, col: readonly number[]): Part {
  const r = rngOf(seed)
  const p = newPart()
  const sx = 0.5 + 0.15 * r()
  const sy = 0.32 + 0.1 * r()
  const sz = 0.42 + 0.12 * r()
  const ns = seed * 0.07
  sphere(p, 0, 0, 0, size * sx, size * sy, size * sz, 10, 6, SUB.pumice, col, (u, v) => 1 + 0.12 * n1(u * 5 + v * 4, ns) + 0.06 * n1(u * 11 - v * 9, ns + 2))
  return p
}

/** モモタマナの実（長さ size、両端の尖った楕円体と竜骨） */
export function fruitT(seed: number, size: number, col: readonly number[]): Part {
  const r = rngOf(seed)
  const p = newPart()
  const W = size * (0.32 + 0.05 * r())
  const H = size * (0.22 + 0.04 * r())
  gridSurface(
    p,
    10,
    7,
    true,
    (u, v) => {
      const a = u * Math.PI * 2
      const x = (v - 0.5) * size
      const prof = Math.pow(Math.sin(v * Math.PI), 0.8)
      const keel = 1 + 0.25 * Math.pow(Math.abs(Math.sin(a)), 6)
      return [x, Math.sin(a) * H * prof * keel, Math.cos(a) * W * prof]
    },
    { sub: SUB.fruitT, col: () => col, pat: (u, v) => [u, v * size] },
  )
  return p
}

/** ゴバンノアシの実（4 稜の角張った実、長さ size） */
export function fruitB(seed: number, size: number, col: readonly number[]): Part {
  const r = rngOf(seed)
  const p = newPart()
  const w = size * (0.42 + 0.06 * r())
  gridSurface(
    p,
    12,
    7,
    true,
    (u, v) => {
      const a = u * Math.PI * 2
      // 四角い断面（超楕円）、底が広く先が細い
      const c = Math.cos(a)
      const s = Math.sin(a)
      const e = 0.45
      const k = 1 / Math.pow(Math.pow(Math.abs(c), 2 / e) + Math.pow(Math.abs(s), 2 / e), e / 2)
      const prof = Math.pow(Math.sin(Math.min(1, v * 1.08) * Math.PI * 0.5 + 0.01), 0.6) * (1 - 0.55 * v * v)
      const top = v > 0.92 ? (v - 0.92) * 2 : 0
      return [c * k * w * prof, (v - 0.5) * size, s * k * w * prof * 0.95 - top * 0.01]
    },
    { sub: SUB.fruitB, col: () => col, pat: (u, v) => [u, v * size] },
  )
  return p
}

/** ヤシの仏炎苞（舟形の薄い殻、長さ size）。凹が上 */
export function spathe(seed: number, size: number, col: readonly number[]): Part {
  const r = rngOf(seed)
  const p = newPart()
  const W = size * (0.1 + 0.03 * r())
  const depth = size * 0.07
  const th = 0.004
  const nu = 6
  const nv = 12
  const f = (u: number, v: number, off: number): [number, number, number] => {
    const x = (v - 0.5) * size
    const prof = Math.pow(Math.sin(v * Math.PI), 0.55) * (1 - 0.25 * v)
    const a = (u - 0.5) * Math.PI * 0.95
    const tw = 0.15 * n1(v * 4, seed)
    return [x, depth * (1 - Math.cos(a)) * prof + off + Math.sin(v * Math.PI) * size * 0.03, Math.sin(a + tw) * W * prof]
  }
  gridSurface(p, nu, nv, false, (u, v) => f(u, v, 0), { sub: SUB.spathe, col: () => col, pat: (u, v) => [u * W * 6, v * size] })
  gridSurface(p, nu, nv, false, (u, v) => f(u, v, -th), { sub: SUB.spathe, col: () => col.map((c) => c * 0.85), flip: true, pat: (u, v) => [u * W * 6, v * size] })
  return p
}

/** ロープの切れ端（長さ size、地面に沿う。局所の y は地面からの高さ） */
export function rope(seed: number, size: number, col: readonly number[]): Part {
  const r = rngOf(seed)
  const p = newPart()
  const rad = 0.006 + 0.003 * r()
  const pts: Array<[number, number, number]> = []
  let x = -size * 0.5
  let z = 0
  let dir = 0
  const segs = 14
  for (let i = 0; i <= segs; i++) {
    pts.push([x, rad * 0.85, z])
    dir += (r() * 2 - 1) * 0.6
    x += Math.cos(dir) * (size / segs)
    z += Math.sin(dir) * (size / segs)
  }
  tube(p, pts, (t, a) => rad * (1 + 0.18 * Math.sin(a * 3 + t * size * 220)) * (t > 0.94 || t < 0.04 ? 1.25 : 1), 6, { sub: SUB.rope, col })
  return p
}

// ---------------------------------------------------------------- ヤシの実

/**
 * ヤシの実（長さ size、3 稜）。長い軸を x、寝かせた姿勢（y が上）。split なら殻の半分を 2 つ並べる。
 */
export function coconut(seed: number, size: number, detail: number, col: readonly number[], split: boolean): Part {
  const r = rngOf(seed)
  if (split) {
    const p = newPart()
    const inner = [0.32, 0.22, 0.13]
    const a = huskHalf(seed, size, detail, col, inner)
    const b = huskHalf(seed + 1, size * 0.97, detail, col, inner)
    // 1 つは伏せ、1 つは開いた面を上に
    for (let i = 0; i < a.pos.length / 3; i++) a.pos[i * 3] -= size * 0.33
    flipY(b)
    for (let i = 0; i < b.pos.length / 3; i++) {
      b.pos[i * 3] += size * 0.32
      b.pos[i * 3 + 2] += size * 0.06
    }
    appendRaw(p, a)
    appendRaw(p, b)
    return p
  }
  const p = newPart()
  const L = size * 0.5
  const W = size * (0.38 + 0.03 * r())
  const nu = detail > 0 ? 14 : 10
  const nv = detail > 0 ? 9 : 7
  gridSurface(
    p,
    nu,
    nv,
    true,
    (u, v) => {
      const a = u * Math.PI * 2
      const t = v * 2 - 1
      // 先（+x）が尖り、付け根（−x）が平ら
      const prof = Math.sqrt(Math.max(0, 1 - t * t)) * (1 - 0.15 * Math.max(0, t)) * (t < -0.85 ? 0.9 : 1)
      const ridge = 1 + 0.07 * Math.pow(Math.abs(Math.cos(a * 1.5)), 4)
      const x = t * L * (t > 0 ? 1.05 : 0.95)
      return [x, Math.cos(a) * W * prof * ridge, Math.sin(a) * W * prof * ridge]
    },
    { sub: SUB.coconut, col: () => col, pat: (u, v) => [u * W * 6, v * size] },
  )
  return p
}

function flipY(p: Part): void {
  for (let i = 0; i < p.pos.length / 3; i++) {
    p.pos[i * 3 + 1] = -p.pos[i * 3 + 1]
    p.nrm[i * 3 + 1] = -p.nrm[i * 3 + 1]
    // 鏡に写すと巻きが逆になるので、z も反転して回転にする
    p.pos[i * 3 + 2] = -p.pos[i * 3 + 2]
    p.nrm[i * 3 + 2] = -p.nrm[i * 3 + 2]
  }
}

function appendRaw(dst: Part, src: Part): void {
  const base = dst.pos.length / 3
  dst.pos.push(...src.pos)
  dst.nrm.push(...src.nrm)
  dst.pat.push(...src.pat)
  dst.edge.push(...src.edge)
  dst.col.push(...src.col)
  dst.sub.push(...src.sub)
  for (const k of src.idx) dst.idx.push(k + base)
}

// ---------------------------------------------------------------- シーグラス・ガンガゼ

/** シーグラス（角の丸い平たい破片、長さ size） */
export function seaGlass(seed: number, size: number, col: readonly number[]): Part {
  const r = rngOf(seed)
  const p = newPart()
  const corners = 5 + Math.floor(r() * 3)
  const rad: number[] = []
  for (let i = 0; i < corners; i++) rad.push(0.65 + 0.35 * r())
  const th = size * (0.14 + 0.06 * r())
  sphere(p, 0, 0, 0, size * 0.5, th * 0.5, size * 0.38, 12, 5, SUB.seaGlass, col, (u) => {
    const x = u * corners
    const i = Math.floor(x) % corners
    const f = x - Math.floor(x)
    const a = rad[i]
    const b = rad[(i + 1) % corners]
    return a + (b - a) * (f * f * (3 - 2 * f))
  })
  return p
}

/** ガンガゼ（殻の直径 size、長い棘） */
export function urchin(seed: number, size: number): Part {
  const r = rngOf(seed)
  const p = newPart()
  const R = size * 0.25
  const body = [0.012, 0.01, 0.012]
  sphere(p, 0, R * 0.6, 0, R, R * 0.6, R, 10, 6, SUB.urchinBody, body)
  const n = 42
  const spineCol = [0.008, 0.007, 0.008]
  for (let i = 0; i < n; i++) {
    // 上半球に偏った向き（フィボナッチ）
    const t = (i + 0.5) / n
    const ph = Math.acos(1 - t * 1.35)
    const th = i * 2.39996 + r() * 0.3
    const d: [number, number, number] = [Math.sin(ph) * Math.cos(th), Math.cos(ph), Math.sin(ph) * Math.sin(th)]
    const len = size * (0.35 + 0.35 * r()) * (d[1] > 0.2 ? 1 : 0.7)
    const o: [number, number, number] = [d[0] * R * 0.95, R * 0.6 + d[1] * R * 0.55, d[2] * R * 0.95]
    // 細い円錐（3 角）
    const tip: [number, number, number] = [o[0] + d[0] * len, Math.max(0.004, o[1] + d[1] * len), o[2] + d[2] * len]
    tube(
      p,
      [o, tip],
      (tt) => 0.0016 * (1 - tt) + 0.0002,
      3,
      { sub: SUB.urchinSpine, col: spineCol, caps: false },
    )
  }
  return p
}
