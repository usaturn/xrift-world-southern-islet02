/**
 * 貝の形（Spec §5.G）。G が書く。F のヤドカリの殻も使う。
 *
 * - makeShell(kind, seed, lod): Cortie/Picado の式の巻貝の BufferGeometry（position・normal・uv・aEdge）。
 *   殻口が +Z、殻頂が +Y の向き、殻の高さを 1 に正規化した大きさで返す（底が y = 0、x・z は境界の箱の中心が 0）。
 *   置く側が拡大する。
 * - buildShellPiece(kind, seed, lod, fragment): 浜に置く貝の全種類（巻貝 6・二枚貝 3・タカラガイ・タコノマクラ）と
 *   破片の生の配列。最も長い寸法を 1 に正規化する（底が y = 0、x・z は中心 0）。
 *
 * 面は 1 枚（Cortie の面・二枚貝の殻）なので、材質は DoubleSide で gl_FrontFacing の裏を内側として塗る。
 * 表（三角形の巻きの向き）は外側。殻口の唇・割れた縁には 1〜2 mm の厚みの帯（aEdge.x = 1）を足す。
 *
 * 属性:
 * - uv: 模様の座標。巻貝は (u = 殻口の周りの角度 0..1, v = 殻頂からの巻きの数（turns）)、二枚貝は (扇の横 0..1, 殻頂からの距離 ρ)、
 *   タカラガイは (長軸の周りの角度 0..1, 長軸に沿う位置 0..1)、タコノマクラは (角度 0..1, 半径 0..1)。
 * - aEdge: (縁の帯 0/1、凸の度合い −1..1（摩耗した殻の凸の所を白く削るのに使う）)。タカラガイは x に殻口の歯の度合い、
 *   タコノマクラは x に裏面（1）を入れる。
 *
 * 継ぎ目（u = 0/1）の頂点は重ねて置き、法線は格子を巻いて隣を引くので同じ値になる（継ぎ目の線が出ない）。
 */
import { BufferAttribute, BufferGeometry } from 'three'
import { mulberry32, type Rng } from './rng'
import { vnoise2 } from './noise'

/** サザエ・タケノコガイ・アマオブネ・バイ・イモガイ・タマガイ */
export type ShellKind = 'sazae' | 'takenoko' | 'amaobune' | 'bai' | 'imogai' | 'tamagai'

export const SHELL_KINDS: readonly ShellKind[] = ['sazae', 'takenoko', 'amaobune', 'bai', 'imogai', 'tamagai']

/** ホタテ・ザルガイ・ハマグリ */
export type BivalveKind = 'scallop' | 'cockle' | 'clam'

/** 浜に置く貝の全種類 */
export type ShellAnyKind = ShellKind | BivalveKind | 'cowrie' | 'sanddollar'

/** 0 = 近い（細かい）、1 = 中、2 = 遠い */
export type ShellLod = 0 | 1 | 2

/**
 * 破片の作り方。
 * - none: 割れていない
 * - lip: 巻貝の体層の先（殻口の側）が 0.3〜0.9 巻き欠けた殻（内側の巻きが見える）
 * - shard: 巻貝の体層の一片（曲がった板）
 * - sector: 二枚貝の扇の一部
 * - radial: 二枚貝の殻頂の側だけが残った破片
 */
export type FragmentMode = 'none' | 'lip' | 'shard' | 'sector' | 'radial'

/** 材質の模様の番号（シェーダーの分岐と同じ） */
export const SHELL_PATTERN: Readonly<Record<ShellAnyKind, number>> = {
  sazae: 0,
  takenoko: 1,
  amaobune: 2,
  bai: 3,
  imogai: 4,
  tamagai: 5,
  scallop: 6,
  cockle: 7,
  clam: 8,
  cowrie: 9,
  sanddollar: 10,
}

export function isGastropod(k: ShellAnyKind): k is ShellKind {
  return (SHELL_KINDS as readonly string[]).includes(k)
}
export function isBivalve(k: ShellAnyKind): k is BivalveKind {
  return k === 'scallop' || k === 'cockle' || k === 'clam'
}

/** 生の配列（最も長い寸法 1、底 y = 0、x・z の中心 0） */
export interface ShellPiece {
  positions: Float32Array
  normals: Float32Array
  uvs: Float32Array
  edge: Float32Array
  index: Uint32Array
  /** 正規化した後の境界の箱の大きさ（x, y, z） */
  size: [number, number, number]
}

// ---------------------------------------------------------------- 小さな道具

const DEG = Math.PI / 180

function smooth(a: number, b: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)))
  return t * t * (3 - 2 * t)
}

/** 周期 1 の滑らかなノイズ（u は 0..1 で巻く。f は 1 周の山の数） */
function ringNoise(u: number, f: number, seed: number): number {
  const a = u * Math.PI * 2
  return vnoise2(Math.cos(a) * f * 0.5 + seed * 13.1, Math.sin(a) * f * 0.5 + seed * 7.7) * 2 - 1
}

/** 1 次元の滑らかなノイズ（−1..1） */
function lineNoise(x: number, seed: number): number {
  return vnoise2(x, seed * 19.3 + 3.1) * 2 - 1
}

// ---------------------------------------------------------------- 格子の面

interface GridOpts {
  nu: number
  nv: number
  /** u が巻く（u = 0 と 1 が同じ点） */
  closedU: boolean
  /** (u, v) ∈ [0,1]² → 位置を out へ書く */
  surf: (u: number, v: number, out: number[]) => void
  /** 模様の座標 */
  uv: (u: number, v: number) => [number, number]
  /** 縁の帯を付ける辺と厚み（正規化前の単位） */
  rim: { uMin?: number; uMax?: number; vMin?: number; vMax?: number }
  /** 外側を判定する: 点 p と法線 n の内積の和が正なら外向き */
  outward: (p: number[], n: number[]) => number
  /** 縁の帯の aEdge.x（既定 1） */
  rimTag?: number
  /** 面の aEdge.x を (u, v) で決める（既定 0） */
  tag?: (u: number, v: number) => number
}

interface RawMesh {
  p: number[]
  n: number[]
  uv: number[]
  e: number[]
  idx: number[]
}

function newRaw(): RawMesh {
  return { p: [], n: [], uv: [], e: [], idx: [] }
}

function cross(ax: number, ay: number, az: number, bx: number, by: number, bz: number, out: number[]): number[] {
  out[0] = ay * bz - az * by
  out[1] = az * bx - ax * bz
  out[2] = ax * by - ay * bx
  return out
}

function norm3(v: number[]): number[] {
  const l = Math.hypot(v[0], v[1], v[2])
  if (l > 1e-12) {
    v[0] /= l
    v[1] /= l
    v[2] /= l
  } else {
    v[0] = 0
    v[1] = 1
    v[2] = 0
  }
  return v
}

/** 格子の面を raw に足す（位置・法線・模様の座標・縁の帯） */
function addGrid(raw: RawMesh, o: GridOpts): void {
  const { nu, nv } = o
  const W = nu + 1
  const H = nv + 1
  const P = new Float64Array(W * H * 3)
  const tmp = [0, 0, 0]
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) {
      o.surf(o.closedU && i === nu ? 0 : i / nu, j / nv, tmp)
      const k = (j * W + i) * 3
      P[k] = tmp[0]
      P[k + 1] = tmp[1]
      P[k + 2] = tmp[2]
    }
  }
  // 法線: 格子の隣の差（巻く u は隣を巻いて引く）
  const N = new Float64Array(W * H * 3)
  const C = new Float64Array(W * H)
  const at = (i: number, j: number, c: number) => P[(j * W + i) * 3 + c]
  const n = [0, 0, 0]
  let orient = 0
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) {
      let i0 = i - 1
      let i1 = i + 1
      if (o.closedU) {
        if (i0 < 0) i0 = nu - 1
        if (i1 > nu) i1 = 1
      } else {
        i0 = Math.max(0, i0)
        i1 = Math.min(nu, i1)
      }
      const j0 = Math.max(0, j - 1)
      const j1 = Math.min(nv, j + 1)
      let dux = at(i1, j, 0) - at(i0, j, 0)
      let duy = at(i1, j, 1) - at(i0, j, 1)
      let duz = at(i1, j, 2) - at(i0, j, 2)
      let dvx = at(i, j1, 0) - at(i, j0, 0)
      let dvy = at(i, j1, 1) - at(i, j0, 1)
      let dvz = at(i, j1, 2) - at(i, j0, 2)
      // 縮んだ点（殻頂など）は 1 つ内側の行・列の差を使う
      if (Math.hypot(dux, duy, duz) < 1e-9) {
        const jj = j === 0 ? Math.min(nv, 1) : Math.max(0, nv - 1)
        dux = at(i1, jj, 0) - at(i0, jj, 0)
        duy = at(i1, jj, 1) - at(i0, jj, 1)
        duz = at(i1, jj, 2) - at(i0, jj, 2)
      }
      if (Math.hypot(dvx, dvy, dvz) < 1e-9) {
        dvx = 1e-6
        dvy = 0
        dvz = 0
      }
      cross(dux, duy, duz, dvx, dvy, dvz, n)
      norm3(n)
      const k = (j * W + i) * 3
      N[k] = n[0]
      N[k + 1] = n[1]
      N[k + 2] = n[2]
      orient += o.outward([P[k], P[k + 1], P[k + 2]], n)
    }
  }
  const flip = orient < 0
  if (flip) for (let k = 0; k < N.length; k++) N[k] = -N[k]
  // 凸の度合い: 法線の向きへの、4 近傍の平均からの出っ張り / 辺の長さ
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) {
      let i0 = i - 1
      let i1 = i + 1
      if (o.closedU) {
        if (i0 < 0) i0 = nu - 1
        if (i1 > nu) i1 = 1
      } else {
        i0 = Math.max(0, i0)
        i1 = Math.min(nu, i1)
      }
      const j0 = Math.max(0, j - 1)
      const j1 = Math.min(nv, j + 1)
      const k = (j * W + i) * 3
      let ax = 0
      let ay = 0
      let az = 0
      let len = 0
      for (const [ii, jj] of [
        [i0, j],
        [i1, j],
        [i, j0],
        [i, j1],
      ]) {
        const q = (jj * W + ii) * 3
        ax += P[q]
        ay += P[q + 1]
        az += P[q + 2]
        len += Math.hypot(P[q] - P[k], P[q + 1] - P[k + 1], P[q + 2] - P[k + 2])
      }
      len = Math.max(1e-9, len / 4)
      const d = (P[k] - ax / 4) * N[k] + (P[k + 1] - ay / 4) * N[k + 1] + (P[k + 2] - az / 4) * N[k + 2]
      C[j * W + i] = Math.max(-1, Math.min(1, (4 * d) / len))
    }
  }
  const base = raw.p.length / 3
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) {
      const k = (j * W + i) * 3
      raw.p.push(P[k], P[k + 1], P[k + 2])
      raw.n.push(N[k], N[k + 1], N[k + 2])
      const u = i / nu
      const v = j / nv
      const t = o.uv(u, v)
      raw.uv.push(t[0], t[1])
      raw.e.push(o.tag ? o.tag(u, v) : 0, C[j * W + i])
    }
  }
  for (let j = 0; j < nv; j++) {
    for (let i = 0; i < nu; i++) {
      const a = base + j * W + i
      const b = a + 1
      const c = a + W
      const d = c + 1
      if (flip) raw.idx.push(a, c, b, b, c, d)
      else raw.idx.push(a, b, c, b, d, c)
    }
  }
  // 縁の帯
  const strip = (cells: Array<[number, number]>, awayOf: (i: number, j: number) => [number, number], t: number) => {
    if (!(t > 0) || cells.length < 2) return
    const sBase = raw.p.length / 3
    const away = [0, 0, 0]
    for (const [i, j] of cells) {
      const k = (j * W + i) * 3
      const [ai, aj] = awayOf(i, j)
      const q = (aj * W + ai) * 3
      // 面の中で縁の外を向く向き（隣の点から縁の点へ、法線の成分を除く）
      away[0] = P[k] - P[q]
      away[1] = P[k + 1] - P[q + 1]
      away[2] = P[k + 2] - P[q + 2]
      const dn = away[0] * N[k] + away[1] * N[k + 1] + away[2] * N[k + 2]
      away[0] -= dn * N[k]
      away[1] -= dn * N[k + 1]
      away[2] -= dn * N[k + 2]
      norm3(away)
      const u = i / nu
      const v = j / nv
      const tt = o.uv(u, v)
      const tag = o.rimTag ?? 1
      // 外の縁（面の上）と内の縁（法線の逆へ t）
      raw.p.push(P[k], P[k + 1], P[k + 2], P[k] - N[k] * t, P[k + 1] - N[k + 1] * t, P[k + 2] - N[k + 2] * t)
      raw.n.push(away[0], away[1], away[2], away[0], away[1], away[2])
      raw.uv.push(tt[0], tt[1], tt[0], tt[1])
      raw.e.push(tag, 0.3, tag, 0.3)
    }
    // 巻きの向きは帯の法線（away）に合わせる
    for (let c = 0; c < cells.length - 1; c++) {
      const a = sBase + c * 2
      const b = a + 1
      const a2 = a + 2
      const b2 = a + 3
      const pa = raw.p.slice(a * 3, a * 3 + 3)
      const pb = raw.p.slice(b * 3, b * 3 + 3)
      const pa2 = raw.p.slice(a2 * 3, a2 * 3 + 3)
      const fn = cross(pa2[0] - pa[0], pa2[1] - pa[1], pa2[2] - pa[2], pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2], [0, 0, 0])
      const nx = raw.n[a * 3]
      const ny = raw.n[a * 3 + 1]
      const nz = raw.n[a * 3 + 2]
      if (fn[0] * nx + fn[1] * ny + fn[2] * nz >= 0) raw.idx.push(a, a2, b, b, a2, b2)
      else raw.idx.push(a, b, a2, b, b2, a2)
    }
  }
  if (o.rim.vMax) {
    const cells: Array<[number, number]> = []
    for (let i = 0; i <= nu; i++) cells.push([i, nv])
    strip(cells, (i, j) => [i, j - 1], o.rim.vMax)
  }
  if (o.rim.vMin) {
    const cells: Array<[number, number]> = []
    for (let i = 0; i <= nu; i++) cells.push([i, 0])
    strip(cells, (i, j) => [i, j + 1], o.rim.vMin)
  }
  if (!o.closedU && o.rim.uMin) {
    const cells: Array<[number, number]> = []
    for (let j = 0; j <= nv; j++) cells.push([0, j])
    strip(cells, (i, j) => [i + 1, j], o.rim.uMin)
  }
  if (!o.closedU && o.rim.uMax) {
    const cells: Array<[number, number]> = []
    for (let j = 0; j <= nv; j++) cells.push([nu, j])
    strip(cells, (i, j) => [i - 1, j], o.rim.uMax)
  }
}

// ---------------------------------------------------------------- 巻貝（Cortie/Picado）

interface CortieParams {
  A: number
  alpha: number
  beta: number
  phi: number
  mu: number
  omega: number
  a: number
  b: number
  t0: number
  t1: number
  /** 螺肋（殻口の周りに n 本） */
  cords?: { n: number; amp: number }
  /** 縦肋（θ に沿って 1 rad あたり n） */
  axial?: { n: number; amp: number }
  /** 結節（1 巻きに N 個） */
  nodules?: { N: number; L: number; P: number; W1: number; W2: number }
}

/** §5.G の表の値（research の props 報告 §2） */
const GASTRO: Readonly<Record<ShellKind, CortieParams>> = {
  sazae: { A: 20, alpha: 83, beta: 42, phi: 0, mu: 0, omega: 0, a: 9, b: 10, t0: -7 * Math.PI, t1: 1.2 * Math.PI, cords: { n: 9, amp: 0.5 } },
  takenoko: { A: 30, alpha: 87.5, beta: 7, phi: 10, mu: 0, omega: 0, a: 3.6, b: 4.2, t0: -16 * Math.PI, t1: 0.6 * Math.PI, axial: { n: 14, amp: 0.4 } },
  amaobune: { A: 10, alpha: 77, beta: 75, phi: 10, mu: 0, omega: 0, a: 11, b: 9.5, t0: -4 * Math.PI, t1: 0.9 * Math.PI, cords: { n: 14, amp: 0.25 } },
  bai: { A: 22, alpha: 84, beta: 28, phi: 75, mu: 4, omega: 0, a: 7, b: 15, t0: -8 * Math.PI, t1: Math.PI },
  imogai: { A: 10, alpha: 85, beta: 80, phi: -28, mu: 0, omega: 0, a: 2.6, b: 15, t0: -9 * Math.PI, t1: Math.PI },
  tamagai: { A: 25, alpha: 83, beta: 42, phi: 70, mu: 10, omega: 30, a: 12, b: 20, t0: -4 * Math.PI, t1: 1.6 * Math.PI },
}

/** 種子で少しずつ変えた値 */
function jitterCortie(p: CortieParams, r: Rng): CortieParams {
  const j = (v: number, f: number) => v * (1 + (r() * 2 - 1) * f)
  return {
    ...p,
    alpha: p.alpha + (r() * 2 - 1) * 0.6,
    beta: p.beta + (r() * 2 - 1) * 2,
    a: j(p.a, 0.07),
    b: j(p.b, 0.07),
    A: j(p.A, 0.05),
    t1: p.t1 + (r() * 2 - 1) * 0.12 * Math.PI,
    cords: p.cords ? { n: p.cords.n, amp: j(p.cords.amp, 0.3) } : undefined,
    axial: p.axial ? { n: p.axial.n, amp: j(p.axial.amp, 0.3) } : undefined,
  }
}

function cortie(p: CortieParams, s: number, th: number, seed: number, out: number[]): void {
  const al = p.alpha * DEG
  const be = p.beta * DEG
  const ph = p.phi * DEG
  const mu = p.mu * DEG
  const om = p.omega * DEG
  const e = Math.exp(th / Math.tan(al))
  let h = 1 / Math.sqrt((Math.cos(s) / p.a) ** 2 + (Math.sin(s) / p.b) ** 2)
  if (p.nodules) {
    const per = (2 * Math.PI) / p.nodules.N
    const l = ((((th / per) % 1) + 1) % 1 - 0.5) * per
    h += p.nodules.L * Math.exp(-(((2 * (s - p.nodules.P)) / p.nodules.W1) ** 2) - ((2 * l) / p.nodules.W2) ** 2)
  }
  if (p.cords) h += p.cords.amp * Math.pow(0.5 + 0.5 * Math.cos(s * p.cords.n), 3)
  if (p.axial) h += p.axial.amp * Math.pow(0.5 + 0.5 * Math.cos(th * p.axial.n), 6)
  // 殻の表面の細かい凹凸（成長の不揃い）
  h *= 1 + 0.012 * lineNoise(th * 3.0 + s * 0.6, seed)
  const cs = Math.cos(s + ph)
  const ss = Math.sin(s + ph)
  const A = p.A
  const xc = (A * Math.sin(be) * Math.cos(th) + h * (cs * Math.cos(th + om) - Math.sin(mu) * ss * Math.sin(th + om))) * e
  const yc = -(A * Math.sin(be) * Math.sin(th) + h * (cs * Math.sin(th + om) + Math.sin(mu) * ss * Math.cos(th + om))) * e
  const zc = (-A * Math.cos(be) + h * ss * Math.cos(mu)) * e
  // (x, y, z)_Cortie → (X, Y, Z) = (x, z, −y): 巻きの軸を +Y（殻頂が上）にする回転
  out[0] = xc
  out[1] = zc
  out[2] = -yc
}

/**
 * θ の標本: 殻口に近い巻きほど細かく（巻きの大きさの平方根に比例、最小 0.35 倍）。
 * 返すのは [t0, t1] を 0..1 に写す関数（格子の v → θ）。
 */
function thetaMap(p: CortieParams, ta: number, tb: number): (v: number) => number {
  const cot = 1 / Math.tan(p.alpha * DEG)
  const n = 256
  const cum = new Float64Array(n + 1)
  for (let k = 1; k <= n; k++) {
    const th = ta + ((tb - ta) * (k - 0.5)) / n
    const w = Math.max(0.2, Math.sqrt(Math.exp((th - p.t1) * cot)))
    cum[k] = cum[k - 1] + w
  }
  const total = cum[n]
  return (v: number) => {
    const target = v * total
    let lo = 0
    let hi = n
    while (hi - lo > 1) {
      const m = (lo + hi) >> 1
      if (cum[m] <= target) lo = m
      else hi = m
    }
    const f = cum[hi] > cum[lo] ? (target - cum[lo]) / (cum[hi] - cum[lo]) : 0
    return ta + ((tb - ta) * (lo + f)) / n
  }
}

/** θ の範囲 [ta, tb] の、重みを掛けた巻きの数（行の数の目安） */
function weightedTurns(p: CortieParams, ta: number, tb: number): number {
  const cot = 1 / Math.tan(p.alpha * DEG)
  let s = 0
  const n = 64
  for (let k = 0; k < n; k++) {
    const th = ta + ((tb - ta) * (k + 0.5)) / n
    s += Math.max(0.2, Math.sqrt(Math.exp((th - p.t1) * cot)))
  }
  return ((s / n) * (tb - ta)) / (2 * Math.PI)
}

const LOD_ROWS: Readonly<Record<ShellLod, number>> = { 0: 11, 1: 7, 2: 4 }
const LOD_COLS: Readonly<Record<ShellLod, number>> = { 0: 14, 1: 9, 2: 6 }
const LOD_MAX_ROWS: Readonly<Record<ShellLod, number>> = { 0: 36, 1: 22, 2: 13 }

function gastropod(kind: ShellKind, seed: number, lod: ShellLod, fragment: FragmentMode): RawMesh {
  const r = mulberry32((seed * 2654435761) >>> 0)
  const p = jitterCortie(GASTRO[kind], r)
  const raw = newRaw()
  const cols = LOD_COLS[lod]
  // 殻の中心の軸（外向きの判定）
  const outward = (q: number[], n: number[]) => q[0] * n[0] + q[2] * n[2]
  const lipT = 0.35 * Math.min(p.a, p.b) // 唇の厚み（h の単位）
  const ns = seed * 0.37
  if (fragment === 'shard') {
    // 体層の一片: θ ∈ [t1 − w, t1 − δ]、殻口の周りの角度の一部
    const w = (0.35 + 0.35 * r()) * 2 * Math.PI
    const d = (0.05 + 0.2 * r()) * 2 * Math.PI
    const ua = r()
    const uw = 0.28 + 0.3 * r()
    const ta = p.t1 - d - w
    const tb = p.t1 - d
    const rows = Math.max(3, Math.round(((tb - ta) / (2 * Math.PI)) * LOD_ROWS[lod] * 1.6))
    const cl = Math.max(3, Math.round(cols * uw * 1.4))
    addGrid(raw, {
      nu: cl,
      nv: rows,
      closedU: false,
      surf: (u, v, out) => {
        const ub = ua + uw * (u + 0.12 * lineNoise(v * 4, ns) * (u < 0.5 ? 1 - u * 2 : (u - 0.5) * 2))
        const th = ta + (tb - ta) * v + 0.35 * lineNoise(ub * 7, ns + 2) * (v < 0.5 ? 1 - v * 2 : (v - 0.5) * 2)
        cortie(p, -Math.PI + 2 * Math.PI * ub, th, seed, out)
      },
      uv: (u, v) => [(ua + uw * u) % 1, (ta + (tb - ta) * v) / (2 * Math.PI)],
      rim: { uMin: lipT * 0.8, uMax: lipT * 0.8, vMin: lipT * 0.8, vMax: lipT * 0.8 },
      outward,
    })
    return raw
  }
  // 殻全体、または殻口の側が欠けた殻
  const lack = fragment === 'lip' ? (0.3 + 0.6 * r()) * 2 * Math.PI : 0
  const tb = p.t1 - lack
  const rows = Math.min(LOD_MAX_ROWS[lod], Math.max(6, Math.round(weightedTurns(p, p.t0, tb) * LOD_ROWS[lod])))
  const map = thetaMap(p, p.t0, tb)
  const jag = fragment === 'lip' ? 0.5 + 0.6 * r() : 0
  addGrid(raw, {
    nu: cols,
    nv: rows,
    closedU: true,
    surf: (u, v, out) => {
      let th = map(v)
      // 割れた縁はぎざぎざ（v = 1 の近くだけ θ をずらす）
      if (jag > 0) th -= jag * (0.5 + 0.5 * ringNoise(u, 5, ns)) * v ** 6
      cortie(p, -Math.PI + 2 * Math.PI * u, th, seed, out)
    },
    uv: (u, v) => [u, map(v) / (2 * Math.PI)],
    rim: { vMax: fragment === 'lip' ? lipT * 0.7 : lipT },
    outward,
  })
  return raw
}

// ---------------------------------------------------------------- 二枚貝

interface BivalveParams {
  /** 輪郭 R(ψ) = cos(ψ)^exp（ψ は殻頂から測った角度） */
  exp: number
  /** 扇の端（度）。これより外は 10° で 0 へ落とし、耳（ear）だけを残す */
  fan: number
  ear: number
  H: number
  ribN: number
  ribSharp: number
  ribAmp: number
  edgeWave: number
  growth: number
  growthF: number
  sx: number
}

const BIVALVE: Readonly<Record<BivalveKind, BivalveParams>> = {
  scallop: { exp: 0.45, fan: 62, ear: 0.3, H: 0.15, ribN: 9, ribSharp: 1.6, ribAmp: 0.045, edgeWave: 0.06, growth: 0.002, growthF: 160, sx: 1 },
  cockle: { exp: 0.8, fan: 90, ear: 0, H: 0.4, ribN: 13, ribSharp: 1.2, ribAmp: 0.035, edgeWave: 0.04, growth: 0.002, growthF: 120, sx: 0.95 },
  clam: { exp: 0.9, fan: 90, ear: 0, H: 0.26, ribN: 0, ribSharp: 1, ribAmp: 0, edgeWave: 0, growth: 0.003, growthF: 140, sx: 1.2 },
}

function bivalve(kind: BivalveKind, seed: number, lod: ShellLod, fragment: FragmentMode): RawMesh {
  const r = mulberry32((seed * 2246822519) >>> 0)
  const b = BIVALVE[kind]
  const H = b.H * (1 + (r() * 2 - 1) * 0.12)
  const psiMax = 89 * DEG
  const fan = b.fan * DEG
  const ribFan = Math.min(fan, 70 * DEG)
  const raw = newRaw()
  const nA = lod === 0 ? 30 : lod === 1 ? 16 : 10
  const nR = lod === 0 ? 10 : lod === 1 ? 7 : 4
  const ns = seed * 0.29
  // 破片の範囲（扇の横 t と半径 ρ）
  let ta = 0
  let tb = 1
  let rhoA = 0
  if (fragment === 'sector') {
    const w = 0.3 + 0.35 * r()
    ta = r() * (1 - w)
    tb = ta + w
  } else if (fragment === 'radial') {
    rhoA = 0
  }
  const rhoMaxBase = fragment === 'radial' ? 0.45 + 0.3 * r() : 1
  const surfAt = (t: number, rho: number, out: number[]) => {
    const psi = -psiMax + 2 * psiMax * t
    const ap = Math.abs(psi)
    let R = Math.pow(Math.max(Math.cos(psi), 0), b.exp)
    if (b.fan < 89) R *= 1 - smooth(fan, fan + 10 * DEG, ap)
    if (b.ear > 0) R = Math.max(R, (b.ear / Math.max(0.3, Math.abs(Math.sin(psi)))) * smooth(fan - 6 * DEG, fan + 2 * DEG, ap))
    R = Math.max(R, 0.04)
    const ribPhase = (psi / (2 * ribFan)) * b.ribN * 2 * Math.PI
    const rib = b.ribN ? Math.pow(0.5 + 0.5 * Math.cos(ribPhase), b.ribSharp) : 0
    const rr = rho * R * (1 + (b.ribN ? b.edgeWave * (rib - 0.5) * smooth(0.85, 1, rho) : 0))
    const x = rr * Math.sin(psi) * b.sx
    const y = rr * Math.cos(psi)
    let z = H * Math.pow(Math.max(0, 1 - rho * rho), 0.6) * Math.pow(rho * R + 0.02, 0.35) * Math.min(1, R * 1.4)
    z += b.ribAmp * rho * rib * Math.min(1, R)
    z += b.growth * Math.sin(rho * b.growthF + lineNoise(rho * 6, ns) * 2) * rho
    // (x, y, z) → (X, Y, Z) = (x, z, −y): ドームを +Y、扇を −Z へ
    out[0] = x
    out[1] = z
    out[2] = -y
  }
  addGrid(raw, {
    nu: Math.max(4, Math.round(nA * (tb - ta))),
    nv: nR,
    closedU: false,
    surf: (u, v, out) => {
      const t = ta + (tb - ta) * u
      // 割れた縁: 扇の横の端と、radial の外の縁をぎざぎざに
      let rho = rhoA + (rhoMaxBase - rhoA) * v
      if (fragment === 'radial') rho = v * (rhoMaxBase + 0.12 * lineNoise(t * 9, ns))
      let tt = t
      if (fragment === 'sector') {
        const edge = u < 0.5 ? 1 - u * 2 : (u - 0.5) * 2
        tt = t + 0.04 * lineNoise(v * 6 + (u < 0.5 ? 0 : 5), ns) * edge ** 3
      }
      surfAt(Math.min(1, Math.max(0, tt)), Math.max(0, rho), out)
    },
    uv: (u, v) => [ta + (tb - ta) * u, fragment === 'radial' ? v * rhoMaxBase : v],
    rim: {
      vMax: 0.012,
      uMin: fragment === 'sector' ? 0.012 : undefined,
      uMax: fragment === 'sector' ? 0.012 : undefined,
    },
    outward: (_q, n) => n[1],
  })
  return raw
}

// ---------------------------------------------------------------- タカラガイ

function cowrie(seed: number, lod: ShellLod): RawMesh {
  const r = mulberry32((seed * 3266489917) >>> 0)
  const raw = newRaw()
  const nu = lod === 0 ? 20 : lod === 1 ? 14 : 10
  const nv = lod === 0 ? 12 : lod === 1 ? 8 : 6
  const hump = 0.6 + 0.08 * (r() * 2 - 1)
  const width = 0.66 + 0.06 * (r() * 2 - 1)
  addGrid(raw, {
    nu,
    nv,
    closedU: true,
    surf: (u, v, out) => {
      // v: 長軸（−1..1）、u: 長軸の周りの角度（0 = 背、0.5 = 腹）
      const ax = -1 + 2 * v
      const a = u * Math.PI * 2
      const rad = Math.sqrt(Math.max(0, 1 - ax * ax)) ** 0.85
      const cy = Math.cos(a)
      const sz = Math.sin(a)
      let y = cy > 0 ? cy * hump : cy * 0.3
      // 腹の殻口の溝と歯
      const slit = Math.exp(-((sz / 0.12) ** 2)) * smooth(-0.3, -0.95, cy)
      y += slit * 0.07
      const teeth = slit * 0.018 * Math.cos(ax * 55)
      out[0] = sz * rad * width * (1 - 0.15 * Math.abs(ax) ** 3)
      out[1] = (y + teeth) * rad
      out[2] = ax
    },
    uv: (u, v) => [u, v],
    rim: {},
    outward: (q, n) => q[0] * n[0] + q[1] * n[1] + q[2] * n[2],
    tag: (u, v) => {
      const a = u * Math.PI * 2
      return Math.exp(-((Math.sin(a) / 0.16) ** 2)) * smooth(-0.3, -0.95, Math.cos(a)) * smooth(0, 0.08, v) * smooth(1, 0.92, v)
    },
  })
  return raw
}

// ---------------------------------------------------------------- タコノマクラ

function sandDollar(seed: number, lod: ShellLod): RawMesh {
  const r = mulberry32((seed * 668265263) >>> 0)
  const raw = newRaw()
  const nA = lod === 0 ? 32 : lod === 1 ? 20 : 12
  const nR = lod === 0 ? 7 : lod === 1 ? 5 : 3
  const dome = 0.075 + 0.02 * r()
  const ns = seed * 0.11
  const edgeR = (a: number) => 1 + 0.015 * ringNoise(a, 6, ns)
  // 上の面
  addGrid(raw, {
    nu: nA,
    nv: nR,
    closedU: true,
    surf: (u, v, out) => {
      const a = u * Math.PI * 2
      const rr = v * edgeR(u)
      const petalA = Math.abs(Math.cos(2.5 * a))
      const petal = smooth(0.22, 0.16, Math.abs(v - 0.38) * (1.4 - 0.6 * petalA)) * smooth(0.5, 0.95, petalA)
      // 縁（v = 1）で y = 0 になり、下の面の縁と閉じる
      const y = dome * Math.sqrt(Math.max(0, 1 - v ** 4)) + 0.012 * (1 - smooth(0.88, 1, v)) - 0.004 * petal
      out[0] = rr * Math.cos(a)
      out[1] = y
      out[2] = rr * Math.sin(a)
    },
    uv: (u, v) => [u, v],
    rim: {},
    outward: (_q, n) => n[1],
  })
  // 下の面（少し凹んだ平らな面）
  addGrid(raw, {
    nu: nA,
    nv: Math.max(3, nR - 2),
    closedU: true,
    surf: (u, v, out) => {
      const a = u * Math.PI * 2
      const rr = v * edgeR(u)
      out[0] = rr * Math.cos(a)
      out[1] = 0.005 * (1 - v * v) + 0.002 * (1 - smooth(0.9, 1, v))
      out[2] = rr * Math.sin(a)
    },
    uv: (u, v) => [u, v],
    rim: {},
    outward: (_q, n) => -n[1],
    tag: () => 1,
  })
  return raw
}

// ---------------------------------------------------------------- 正規化と組み立て

function normalize(raw: RawMesh, mode: 'maxDim' | 'height'): ShellPiece {
  const n = raw.p.length / 3
  let minX = Infinity
  let minY = Infinity
  let minZ = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let maxZ = -Infinity
  for (let i = 0; i < n; i++) {
    const x = raw.p[i * 3]
    const y = raw.p[i * 3 + 1]
    const z = raw.p[i * 3 + 2]
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (z < minZ) minZ = z
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
    if (z > maxZ) maxZ = z
  }
  const sx = maxX - minX
  const sy = maxY - minY
  const sz = maxZ - minZ
  const s = 1 / Math.max(1e-9, mode === 'height' ? sy : Math.max(sx, sy, sz))
  const cx = (minX + maxX) / 2
  const cz = (minZ + maxZ) / 2
  const positions = new Float32Array(n * 3)
  for (let i = 0; i < n; i++) {
    positions[i * 3] = (raw.p[i * 3] - cx) * s
    positions[i * 3 + 1] = (raw.p[i * 3 + 1] - minY) * s
    positions[i * 3 + 2] = (raw.p[i * 3 + 2] - cz) * s
  }
  return {
    positions,
    normals: new Float32Array(raw.n),
    uvs: new Float32Array(raw.uv),
    edge: new Float32Array(raw.e),
    index: new Uint32Array(raw.idx),
    size: [sx * s, sy * s, sz * s],
  }
}

/** 巻貝の殻口が +Z を向くよう、+Y まわりに回す */
function faceApertureZ(raw: RawMesh, kind: ShellKind): void {
  const p = GASTRO[kind]
  const cot = 1 / Math.tan(p.alpha * DEG)
  const t = p.t1
  // 巻きの中心の道筋の接線（Cortie の x, y）→ (X, Z) = (x, −y)
  const dx = cot * Math.cos(t) - Math.sin(t)
  const dy = -(cot * Math.sin(t) + Math.cos(t))
  const dX = dx
  const dZ = -dy
  const a = Math.atan2(-dX, dZ)
  const c = Math.cos(a)
  const s = Math.sin(a)
  const rot = (arr: number[]) => {
    for (let i = 0; i < arr.length; i += 3) {
      const x = arr[i]
      const z = arr[i + 2]
      arr[i] = x * c + z * s
      arr[i + 2] = -x * s + z * c
    }
  }
  rot(raw.p)
  rot(raw.n)
}

/** 浜に置く貝の全種類と破片の生の配列（最も長い寸法 1） */
export function buildShellPiece(kind: ShellAnyKind, seed: number, lod: ShellLod, fragment: FragmentMode = 'none'): ShellPiece {
  if (isGastropod(kind)) {
    const f = fragment === 'lip' || fragment === 'shard' ? fragment : 'none'
    const raw = gastropod(kind, seed, lod, f)
    faceApertureZ(raw, kind)
    return normalize(raw, 'maxDim')
  }
  if (isBivalve(kind)) {
    const f = fragment === 'sector' || fragment === 'radial' ? fragment : 'none'
    return normalize(bivalve(kind, seed, lod, f), 'maxDim')
  }
  if (kind === 'cowrie') return normalize(cowrie(seed, lod), 'maxDim')
  return normalize(sandDollar(seed, lod), 'maxDim')
}

/** 生の配列から BufferGeometry を作る */
export function shellPieceGeometry(piece: ShellPiece): BufferGeometry {
  const g = new BufferGeometry()
  g.setAttribute('position', new BufferAttribute(piece.positions, 3))
  g.setAttribute('normal', new BufferAttribute(piece.normals, 3))
  g.setAttribute('uv', new BufferAttribute(piece.uvs, 2))
  g.setAttribute('aEdge', new BufferAttribute(piece.edge, 2))
  g.setIndex(new BufferAttribute(piece.index, 1))
  g.computeBoundingBox()
  g.computeBoundingSphere()
  return g
}

/**
 * 巻貝（割れていない殻）。殻口が +Z、殻頂が +Y、高さ 1（底 y = 0、x・z は中心 0）。F のヤドカリの殻にも使う。
 */
export function makeShell(kind: ShellKind, seed: number, lod: ShellLod): BufferGeometry {
  const raw = gastropod(kind, seed, lod, 'none')
  faceApertureZ(raw, kind)
  return shellPieceGeometry(normalize(raw, 'height'))
}
