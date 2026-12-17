/**
 * 小物の配置（Spec §3.4・§5.G）。G が書く。placeProps は純粋関数（同じ場・ティアで同じ結果）。
 *
 * - items: D の地面のマスク（風下の印）と接触の影が読む大まかな一覧（x, z, 高さ h, 半径 r）。
 *   高さ 4 cm を超える物（流木・小枝・瓶・浮き球・ヤシの実・ヤシの殻・仏炎苞・クモガイ・海藻の塊）を入れる。
 * - そのほかの配列は G の描画が読む詳しい置き方。高さ（y）は描画の側で形の最も低い点から決める（meshHeightAt）。
 *
 * 置き方（§5.G）: 貝とサンゴ片の 70 % を漂着物の帯（wrackPoints(0.25) に沿って ±0.25 m のガウス）、15 % を古い帯
 * （wrackPoints(0.5, true)）、残りを浜全体に。新しい殻は遡上帯だけ。主浜の V07 の辺り（x ∈ [−14, 0]）の帯を濃くする。
 * 岩・潮だまり・ヤシの根元・見せ場の物・カニの巣穴の周りには置かない。
 */
import { SEED } from '../constants'
import type { IslandField } from '../islandField'
import type { QualityTier } from '../quality'
import { randGauss, randInt, randRange, stream, type Rng } from '../rng'
import type { BivalveKind, FragmentMode, ShellAnyKind, ShellKind } from '../shellGeometry'
import { BEACH_ROCKS, OUTCROP, ROCKS, SHOWCASE, TIDE_POOL } from './core'
import { BURROWS } from './fauna'
import { palmCrowns, palmRoots } from './palms'

export type PropKind =
  | 'driftwood'
  | 'letterBottle'
  | 'glassFloat'
  | 'floatingBottle'
  | 'coconut'
  | 'coconutHusk'
  | 'shell'
  | 'coralRubble'
  | 'seaweed'
  | 'wrack'
  | 'tidePoolItem'
  | 'bottle'
  | 'stick'
  | 'conch'
  | 'spathe'

export interface PropPlacement {
  kind: PropKind
  x: number
  /** 置く高さ（meshHeightAt。浮かぶ物は 0） */
  y: number
  z: number
  /** 向き（rad、+Y まわり） */
  yaw: number
  scale: number
  seed: number
  /** 地面からの高さ（m）と半径（m）。D の風下の印・接触の影に使う */
  h: number
  r: number
}

/** どの帯に置いたか（色の乾き・白化に使う） */
export type Band = 'new' | 'old' | 'beach' | 'swash'

/** 小物の共通の置き方 */
export interface SmallPlacement {
  x: number
  z: number
  yaw: number
  /** 最も長い寸法（m） */
  size: number
  seed: number
  /** 大きさに対する埋める割合（0.05〜0.3） */
  bury: number
  /** 白化（×0.9〜1.15） */
  bleach: number
  band: Band
}

export type ShellCondition = 'fragment' | 'worn' | 'fresh'

export interface ShellPlacement extends SmallPlacement {
  kind: ShellAnyKind
  fragment: FragmentMode
  condition: ShellCondition
  /** 2 mm の穿孔 */
  hole: boolean
  /** 二枚貝を凹面を上に置く */
  concaveUp: boolean
  /** 詳しさ（0 = 近い、2 = 遠い） */
  lod: 0 | 1 | 2
}

export type DebrisKind = 'husk' | 'pumice' | 'fruitT' | 'fruitB' | 'spathe' | 'rope'

export interface DebrisPlacement extends SmallPlacement {
  kind: DebrisKind
}

export type BottleKind = 'bordeaux' | 'beer' | 'rum'

export interface BottlePlacement {
  x: number
  z: number
  yaw: number
  kind: BottleKind
  /** 透過の色（線形） */
  tint: [number, number, number]
  /** 曇り 0..1 */
  frost: number
  /** 中の砂の割合（体積の 0.15〜0.35） */
  sand: number
  /** 直径に対する埋める割合 */
  bury: number
  /** 長い軸の傾き（度、水平から。立てない） */
  tiltDeg: number
  /** 長い軸まわりの回転 */
  roll: number
  seed: number
}

export interface CoconutPlacement {
  x: number
  z: number
  yaw: number
  seed: number
  /** 長さ（m） */
  size: number
  green: boolean
  split: boolean
  bury: number
}

export interface StickPlacement {
  x: number
  z: number
  yaw: number
  length: number
  radius: number
  seed: number
}

export interface SeaGlassPlacement extends SmallPlacement {
  color: [number, number, number]
}

export interface PlacedProps {
  items: PropPlacement[]
  shells: ShellPlacement[]
  coral: SmallPlacement[]
  seaweed: SmallPlacement[]
  debris: DebrisPlacement[]
  seaGlass: SeaGlassPlacement[]
  bottles: BottlePlacement[]
  coconuts: CoconutPlacement[]
  sticks: StickPlacement[]
  conchs: SmallPlacement[]
  /** 潮だまりの中のガンガゼ（x, z, 大きさ） */
  urchins: SmallPlacement[]
  /** 潮だまりの縁のアマオブネの群れ */
  nerites: ShellPlacement[]
  letterBottle: { x: number; z: number; yaw: number }
  glassFloat: { x: number; z: number; yaw: number }
  floatingBottle: { x: number; z: number; yaw: number }
  driftwood: { x: number; z: number; yaw: number }
  /** オカヤドカリが集まる割れたヤシの実 */
  hermitCoconut: CoconutPlacement
}

// ---------------------------------------------------------------- 置き場の重なり

class Occupancy {
  private cells = new Map<number, Array<[number, number, number]>>()
  private readonly cell = 1

  private key(i: number, j: number): number {
    return (i + 4096) * 8192 + (j + 4096)
  }

  add(x: number, z: number, r: number): void {
    const i = Math.floor(x / this.cell)
    const j = Math.floor(z / this.cell)
    const k = this.key(i, j)
    let list = this.cells.get(k)
    if (!list) {
      list = []
      this.cells.set(k, list)
    }
    list.push([x, z, r])
  }

  /** 円が既存の円と重ならない（slack は重なりを許す割合） */
  free(x: number, z: number, r: number, slack = 0): boolean {
    const i0 = Math.floor(x / this.cell)
    const j0 = Math.floor(z / this.cell)
    const reach = Math.ceil((r + 3) / this.cell)
    for (let j = j0 - reach; j <= j0 + reach; j++) {
      for (let i = i0 - reach; i <= i0 + reach; i++) {
        const list = this.cells.get(this.key(i, j))
        if (!list) continue
        for (const [px, pz, pr] of list) {
          const d = Math.hypot(px - x, pz - z)
          if (d < (r + pr) * (1 - slack)) return false
        }
      }
    }
    return true
  }
}

/** 大きな物（岩・ヤシ・潮だまり・見せ場）の周りの置かない円 */
function reserveFixed(occ: Occupancy): void {
  for (const r of ROCKS) occ.add(r.x, r.z, Math.max(r.size[0], r.size[2]) * 0.5 + 0.3)
  for (const b of BEACH_ROCKS) {
    const a = (b.yawDeg * Math.PI) / 180
    for (const t of [-0.35, 0, 0.35]) occ.add(b.x + Math.cos(a) * b.length * t, b.z - Math.sin(a) * b.length * t, b.width * 0.5 + 0.2)
  }
  occ.add(TIDE_POOL.x, TIDE_POOL.z, TIDE_POOL.r + 0.4)
  for (const p of palmRoots()) occ.add(p.x, p.z, p.r + 0.35)
  for (const [x, z] of BURROWS) occ.add(x, z, 0.35)
  for (const [x, z] of SHOWCASE.crabs) occ.add(x, z, 0.3)
  occ.add(SHOWCASE.hermitCoconut.x, SHOWCASE.hermitCoconut.z, 0.9)
  occ.add(SHOWCASE.letterBottle.x, SHOWCASE.letterBottle.z, 0.32)
  occ.add(SHOWCASE.glassFloat.x, SHOWCASE.glassFloat.z, 0.28)
  // 流木（長さ約 4 m、汀線に 15°）は軸に沿った 5 つの円
  const dw = SHOWCASE.driftwood
  const a = driftwoodYaw()
  for (const t of [-1.6, -0.8, 0, 0.8, 1.6]) occ.add(dw.x + Math.cos(a) * t, dw.z - Math.sin(a) * t, 0.55)
}

/** 流木の向き（+Y まわり、長い軸 = ローカル +X）。主浜の汀線（ほぼ x に沿う）から 15° */
export function driftwoodYaw(): number {
  return (SHOWCASE.driftwood.angleToShoreDeg * Math.PI) / 180
}

// ---------------------------------------------------------------- 場所の選び方

interface Ctx {
  field: IslandField
  occ: Occupancy
  wrack: Array<[number, number]>
  wrackW: Float64Array
  old: Array<[number, number]>
  oldW: Float64Array
}

/** 主浜の V07 の辺りを濃くする重み */
function wrackWeight(x: number, z: number): number {
  let w = 1
  if (x > -14 && x < 0 && z < -18) w = 3.2
  if (x > -11 && x < -3 && z < -18) w = 5
  // 岬の岩場には帯を作らない
  if (Math.hypot(x - OUTCROP.x, z - OUTCROP.z) < OUTCROP.r + 2) w = 0
  return w
}

function cumulative(pts: Array<[number, number]>): Float64Array {
  const c = new Float64Array(pts.length)
  let s = 0
  for (let i = 0; i < pts.length; i++) {
    s += wrackWeight(pts[i][0], pts[i][1])
    c[i] = s
  }
  return c
}

function pickWeighted(r: Rng, pts: Array<[number, number]>, cum: Float64Array): [number, number] | null {
  if (pts.length === 0) return null
  const total = cum[cum.length - 1]
  if (!(total > 0)) return null
  const t = r() * total
  let lo = 0
  let hi = cum.length - 1
  while (lo < hi) {
    const m = (lo + hi) >> 1
    if (cum[m] < t) lo = m + 1
    else hi = m
  }
  return pts[lo]
}

/** 浜の上の点か（陸で、草地より低い、岬の岩場の外） */
function onBeach(f: IslandField, x: number, z: number, hMin: number, hMax: number): boolean {
  const H = f.meshHeightAt(x, z)
  if (!(H >= hMin && H <= hMax)) return false
  if (Math.hypot(x - OUTCROP.x, z - OUTCROP.z) < OUTCROP.r + 1) return false
  return true
}

/** 帯（新しい・古い）の点の近く */
function nearBand(c: Ctx, r: Rng, which: 'new' | 'old', sigma: number): [number, number] | null {
  const p = which === 'new' ? pickWeighted(r, c.wrack, c.wrackW) : pickWeighted(r, c.old, c.oldW)
  if (!p) return null
  return [p[0] + randGauss(r) * sigma, p[1] + randGauss(r) * sigma]
}

const BEACH_THETA: ReadonlyArray<readonly [number, number]> = [
  // 主浜（南）と東の浜、西の砂嘴（方位 θ = atan2(z, x)）
  [-2.75, -0.75],
  [-0.62, -0.32],
  [2.75, 3.1],
]

/** 浜全体の点（汀線から d ∈ [dMin, dMax]） */
function onWholeBeach(c: Ctx, r: Rng, dMin: number, dMax: number): [number, number] {
  const arcs = BEACH_THETA
  let total = 0
  for (const [a, b] of arcs) total += b - a
  let t = r() * total
  let th = arcs[0][0]
  for (const [a, b] of arcs) {
    if (t <= b - a) {
      th = a + t
      break
    }
    t -= b - a
  }
  const d = randRange(r, dMin, dMax)
  // pointAtShoreDistance は場のモジュールにあるが、ここでは半径の近似で十分（後で高さで確かめる）
  const f = c.field
  let lo = 2
  let hi = 140
  const cs = Math.cos(th)
  const sn = Math.sin(th)
  for (let k = 0; k < 30; k++) {
    const m = 0.5 * (lo + hi)
    if (f.shoreParam(m * cs, m * sn) > d) lo = m
    else hi = m
  }
  const rr = 0.5 * (lo + hi)
  return [rr * cs, rr * sn]
}

/** 遡上帯の点（高さ 0.02〜0.42 m） */
function inSwash(c: Ctx, r: Rng): [number, number] | null {
  for (let k = 0; k < 12; k++) {
    const p = r() < 0.6 ? nearBand(c, r, 'new', 0.3) : onWholeBeach(c, r, 0.2, 3.5)
    if (!p) continue
    // 帯の点から海側へ 0.5〜3 m ずらす
    const [x, z] = p
    const H = c.field.meshHeightAt(x, z)
    if (H > 0.42) {
      // 海側（高さが下がる向き）へ
      const g = gradDown(c.field, x, z)
      const step = randRange(r, 0.6, 3.2)
      const qx = x + g[0] * step
      const qz = z + g[1] * step
      const Hq = c.field.meshHeightAt(qx, qz)
      if (Hq > 0.02 && Hq < 0.42) return [qx, qz]
      continue
    }
    if (H > 0.02) return [x, z]
  }
  return null
}

function gradDown(f: IslandField, x: number, z: number): [number, number] {
  const e = 0.4
  const gx = f.meshHeightAt(x + e, z) - f.meshHeightAt(x - e, z)
  const gz = f.meshHeightAt(x, z + e) - f.meshHeightAt(x, z - e)
  const l = Math.hypot(gx, gz) || 1
  return [-gx / l, -gz / l]
}

/** 置き場を探して確保する */
function place(
  c: Ctx,
  _r: Rng,
  radius: number,
  gen: () => [number, number] | null,
  hMin: number,
  hMax: number,
  slack = 0,
  tries = 10,
): [number, number] | null {
  for (let k = 0; k < tries; k++) {
    const p = gen()
    if (!p) continue
    if (!onBeach(c.field, p[0], p[1], hMin, hMax)) continue
    if (!c.occ.free(p[0], p[1], radius, slack)) continue
    c.occ.add(p[0], p[1], radius)
    return p
  }
  return null
}

// ---------------------------------------------------------------- 貝

const GASTRO_SIZE: Readonly<Record<ShellKind, [number, number]>> = {
  sazae: [0.04, 0.075],
  takenoko: [0.035, 0.07],
  amaobune: [0.015, 0.025],
  bai: [0.03, 0.055],
  imogai: [0.03, 0.06],
  tamagai: [0.02, 0.04],
}
const BIVALVE_SIZE: Readonly<Record<BivalveKind, [number, number]>> = {
  scallop: [0.045, 0.08],
  cockle: [0.03, 0.055],
  clam: [0.03, 0.06],
}

function pickShellKind(r: Rng): ShellAnyKind {
  const t = r()
  if (t < 0.45) {
    const g: ShellKind[] = ['sazae', 'takenoko', 'amaobune', 'bai', 'imogai', 'tamagai']
    const w = [0.18, 0.16, 0.16, 0.14, 0.18, 0.18]
    let s = r()
    for (let i = 0; i < g.length; i++) {
      s -= w[i]
      if (s <= 0) return g[i]
    }
    return 'tamagai'
  }
  if (t < 0.85) {
    const s = r()
    return s < 0.32 ? 'scallop' : s < 0.68 ? 'cockle' : 'clam'
  }
  return t < 0.93 ? 'cowrie' : 'sanddollar'
}

function shellSize(kind: ShellAnyKind, r: Rng): number {
  if (kind === 'cowrie') return randRange(r, 0.022, 0.04)
  if (kind === 'sanddollar') return randRange(r, 0.05, 0.085)
  if (kind === 'scallop' || kind === 'cockle' || kind === 'clam') {
    const [a, b] = BIVALVE_SIZE[kind]
    return randRange(r, a, b)
  }
  const [a, b] = GASTRO_SIZE[kind]
  return randRange(r, a, b)
}

function fragmentModeOf(kind: ShellAnyKind, r: Rng): FragmentMode {
  if (kind === 'scallop' || kind === 'cockle' || kind === 'clam') return r() < 0.6 ? 'sector' : 'radial'
  if (kind === 'cowrie' || kind === 'sanddollar') return 'none'
  return r() < 0.55 ? 'lip' : 'shard'
}

function makeShells(c: Ctx, tier: QualityTier): ShellPlacement[] {
  const r = stream(SEED, 'props/shells')
  const n = tier === 'high' ? 300 : 110
  const out: ShellPlacement[] = []
  // V06 の手前（カメラから 1〜2 m）に、細部の見える貝を少し置く
  const fixed: ReadonlyArray<readonly [number, number, ShellAnyKind, ShellCondition, FragmentMode, number]> = [
    [1.75, -23.05, 'sazae', 'worn', 'none', 0.055],
    [1.2, -23.4, 'cockle', 'worn', 'none', 0.042],
    [0.85, -23.0, 'cowrie', 'worn', 'none', 0.032],
    [2.1, -22.7, 'bai', 'fragment', 'lip', 0.04],
    [1.45, -22.75, 'scallop', 'fragment', 'sector', 0.045],
  ]
  for (const [x, z, kind, condition, fragment, size] of fixed) {
    if (!c.occ.free(x, z, size * 0.55)) continue
    c.occ.add(x, z, size * 0.55)
    out.push({ x, z, yaw: r() * Math.PI * 2, size, seed: randInt(r, 1, 1 << 30), bury: 0.08, bleach: 1, band: 'new', kind, fragment, condition, hole: false, concaveUp: false, lod: 2 })
  }
  for (let i = out.length; i < n; i++) {
    let kind = pickShellKind(r)
    const u = r()
    let condition: ShellCondition = u < 0.55 ? 'fragment' : u < 0.85 ? 'worn' : 'fresh'
    // タカラガイ・タコノマクラは割れた形を持たないので、破片の代わりに摩耗した殻にする
    if (condition === 'fragment' && (kind === 'cowrie' || kind === 'sanddollar')) {
      if (r() < 0.6) kind = 'cockle'
      else condition = 'worn'
    }
    const fragment: FragmentMode = condition === 'fragment' ? fragmentModeOf(kind, r) : 'none'
    let size = shellSize(kind, r)
    if (fragment !== 'none') size *= randRange(r, 0.5, 0.85)
    const radius = size * 0.55
    let band: Band
    let pos: [number, number] | null
    const v = r()
    if (condition === 'fresh') {
      band = 'swash'
      pos = place(c, r, radius, () => inSwash(c, r), 0.02, 0.45, 0.1)
    } else if (v < 0.72) {
      band = 'new'
      pos = place(c, r, radius, () => nearBand(c, r, 'new', 0.22), 0.05, 1.6, 0.1)
    } else if (v < 0.88) {
      band = 'old'
      pos = place(c, r, radius, () => nearBand(c, r, 'old', 0.3), 0.3, 1.8, 0.1)
    } else {
      band = 'beach'
      pos = place(c, r, radius, () => onWholeBeach(c, r, 0.5, 11), 0.1, 1.8, 0.1)
    }
    if (!pos) continue
    const isBiv = kind === 'scallop' || kind === 'cockle' || kind === 'clam'
    out.push({
      x: pos[0],
      z: pos[1],
      yaw: r() * Math.PI * 2,
      size,
      seed: randInt(r, 1, 1 << 30),
      bury: randRange(r, 0.05, 0.3),
      bleach: randRange(r, 0.9, 1.15) * (band === 'old' ? 1.08 : 1),
      band,
      kind,
      fragment,
      condition,
      hole: r() < 0.1,
      concaveUp: isBiv && r() < 0.25,
      lod: 2,
    })
  }
  return out
}

// ---------------------------------------------------------------- その他の小物

function bandPos(c: Ctx, r: Rng, radius: number, wNew: number, wOld: number, slack = 0.1): { p: [number, number]; band: Band } | null {
  const v = r()
  if (v < wNew) {
    const p = place(c, r, radius, () => nearBand(c, r, 'new', 0.25), 0.05, 1.6, slack)
    return p ? { p, band: 'new' } : null
  }
  if (v < wNew + wOld) {
    const p = place(c, r, radius, () => nearBand(c, r, 'old', 0.3), 0.3, 1.8, slack)
    return p ? { p, band: 'old' } : null
  }
  const p = place(c, r, radius, () => onWholeBeach(c, r, 0.5, 11), 0.1, 1.8, slack)
  return p ? { p, band: 'beach' } : null
}

function makeCoral(c: Ctx, tier: QualityTier): SmallPlacement[] {
  const r = stream(SEED, 'props/coral')
  const n = tier === 'high' ? 90 : 40
  const out: SmallPlacement[] = []
  for (let i = 0; i < n; i++) {
    const size = randRange(r, 0.05, 0.16)
    const q = bandPos(c, r, size * 0.45, 0.7, 0.15)
    if (!q) continue
    out.push({ x: q.p[0], z: q.p[1], yaw: r() * Math.PI * 2, size, seed: randInt(r, 1, 1 << 30), bury: randRange(r, 0.05, 0.3), bleach: randRange(r, 0.9, 1.15), band: q.band })
  }
  return out
}

function makeSeaweed(c: Ctx, tier: QualityTier): SmallPlacement[] {
  const r = stream(SEED, 'props/seaweed')
  const n = tier === 'high' ? 60 : 40
  const out: SmallPlacement[] = []
  for (let i = 0; i < n; i++) {
    const size = randRange(r, 0.16, 0.48)
    let band: Band = 'new'
    let p: [number, number] | null
    if (r() < 0.22) {
      band = 'swash'
      p = place(c, r, size * 0.4, () => inSwash(c, r), 0.02, 0.45, 0.3)
    } else {
      p = place(c, r, size * 0.4, () => nearBand(c, r, 'new', 0.2), 0.05, 1.6, 0.3)
    }
    if (!p) continue
    out.push({ x: p[0], z: p[1], yaw: r() * Math.PI * 2, size, seed: randInt(r, 1, 1 << 30), bury: 0, bleach: 1, band })
  }
  return out
}

function makeDebris(c: Ctx, tier: QualityTier): DebrisPlacement[] {
  const r = stream(SEED, 'props/debris')
  const hi = tier === 'high'
  const plan: Array<{ kind: DebrisKind; n: number; size: [number, number]; wNew: number; wOld: number }> = [
    { kind: 'husk', n: hi ? 32 : 16, size: [0.18, 0.26], wNew: 0.45, wOld: 0.35 },
    { kind: 'pumice', n: hi ? 15 : 8, size: [0.03, 0.1], wNew: 0.65, wOld: 0.25 },
    { kind: 'fruitT', n: hi ? 12 : 6, size: [0.045, 0.065], wNew: 0.55, wOld: 0.35 },
    { kind: 'fruitB', n: hi ? 8 : 4, size: [0.08, 0.11], wNew: 0.55, wOld: 0.35 },
    { kind: 'spathe', n: hi ? 4 : 2, size: [0.6, 1.0], wNew: 0.2, wOld: 0.6 },
    { kind: 'rope', n: hi ? 2 : 1, size: [0.35, 0.7], wNew: 0.7, wOld: 0.3 },
  ]
  const out: DebrisPlacement[] = []
  for (const p of plan) {
    for (let i = 0; i < p.n; i++) {
      const size = randRange(r, p.size[0], p.size[1])
      const radius = p.kind === 'spathe' || p.kind === 'rope' ? size * 0.3 : size * 0.5
      const q = bandPos(c, r, radius, p.wNew, p.wOld, 0.05)
      if (!q) continue
      out.push({
        kind: p.kind,
        x: q.p[0],
        z: q.p[1],
        yaw: r() * Math.PI * 2,
        size,
        seed: randInt(r, 1, 1 << 30),
        bury: p.kind === 'spathe' || p.kind === 'rope' ? randRange(r, 0.02, 0.08) : randRange(r, 0.08, 0.25),
        bleach: randRange(r, 0.9, 1.1),
        band: q.band,
      })
    }
  }
  return out
}

const SEA_GLASS_COLORS: ReadonlyArray<[number, number, number]> = [
  [0.22, 0.42, 0.2],
  [0.3, 0.5, 0.26],
  [0.36, 0.2, 0.08],
  [0.7, 0.74, 0.72],
  [0.62, 0.7, 0.66],
  [0.12, 0.26, 0.5],
]

function makeSeaGlass(c: Ctx, tier: QualityTier): SeaGlassPlacement[] {
  const r = stream(SEED, 'props/seaglass')
  const n = tier === 'high' ? 20 : 10
  const out: SeaGlassPlacement[] = []
  for (let i = 0; i < n; i++) {
    const size = randRange(r, 0.012, 0.03)
    const swash = r() < 0.5
    const p = swash
      ? place(c, r, size * 0.6, () => inSwash(c, r), 0.02, 0.45, 0.1)
      : place(c, r, size * 0.6, () => nearBand(c, r, 'new', 0.3), 0.05, 1.6, 0.1)
    if (!p) continue
    const ci = Math.min(SEA_GLASS_COLORS.length - 1, Math.floor(Math.pow(r(), 1.3) * SEA_GLASS_COLORS.length))
    out.push({
      x: p[0],
      z: p[1],
      yaw: r() * Math.PI * 2,
      size,
      seed: randInt(r, 1, 1 << 30),
      bury: randRange(r, 0.05, 0.2),
      bleach: 1,
      band: swash ? 'swash' : 'new',
      color: SEA_GLASS_COLORS[ci],
    })
  }
  return out
}

const BOTTLE_TINTS: Readonly<Record<BottleKind, Array<[number, number, number]>>> = {
  bordeaux: [
    [0.16, 0.36, 0.12],
    [0.22, 0.42, 0.16],
  ],
  beer: [
    [0.42, 0.18, 0.04],
    [0.3, 0.46, 0.2],
  ],
  rum: [[0.1, 0.16, 0.08]],
}

function makeBottles(c: Ctx, tier: QualityTier): BottlePlacement[] {
  const r = stream(SEED, 'props/bottles')
  const n = tier === 'high' ? 4 : 3
  const kinds: BottleKind[] = ['bordeaux', 'beer', 'rum', 'beer']
  const out: BottlePlacement[] = []
  // 1 本目は V07 の手前の帯に置く（受け入れの瓶）
  const fixed: Array<[number, number]> = [[-8.15, -24.95]]
  for (let i = 0; i < n; i++) {
    const kind = kinds[i % kinds.length]
    let p: [number, number] | null = null
    if (i < fixed.length && c.occ.free(fixed[i][0], fixed[i][1], 0.2)) {
      p = fixed[i]
      c.occ.add(p[0], p[1], 0.2)
    } else {
      // ほかの瓶は主浜の見せ場（x ∈ [−14, 2]）の外へ散らす
      p = place(
        c,
        r,
        0.2,
        () => {
          const q = nearBand(c, r, r() < 0.6 ? 'new' : 'old', 0.25)
          return q && (q[0] < -14 || q[0] > 2) ? q : null
        },
        0.1,
        1.8,
        0,
        40,
      )
    }
    if (!p) continue
    const tints = BOTTLE_TINTS[kind]
    out.push({
      x: p[0],
      z: p[1],
      yaw: r() * Math.PI * 2,
      kind,
      tint: tints[Math.floor(r() * tints.length) % tints.length],
      frost: randRange(r, 0.45, 0.85),
      sand: randRange(r, 0.15, 0.35),
      bury: randRange(r, 0.2, 0.5),
      tiltDeg: randRange(r, -6, 8),
      roll: r() * Math.PI * 2,
      seed: randInt(r, 1, 1 << 30),
    })
  }
  return out
}

function makeCoconuts(c: Ctx, tier: QualityTier): CoconutPlacement[] {
  const r = stream(SEED, 'props/coconuts')
  const out: CoconutPlacement[] = []
  const crowns = palmCrowns().filter((p) => !p.background && !p.id.startsWith('J'))
  let splitLeft = 3
  for (const cr of crowns) {
    const n = tier === 'high' ? randInt(r, 3, 7) : randInt(r, 1, 3)
    for (let i = 0; i < n; i++) {
      const size = randRange(r, 0.24, 0.3)
      const p = place(
        c,
        r,
        size * 0.55,
        () => {
          const a = r() * Math.PI * 2
          const d = Math.sqrt(r()) * cr.r * 0.55
          return [cr.x + Math.cos(a) * d, cr.z + Math.sin(a) * d]
        },
        0.25,
        8,
        0,
        14,
      )
      if (!p) continue
      const split = splitLeft > 0 && r() < 0.12
      if (split) splitLeft--
      out.push({ x: p[0], z: p[1], yaw: r() * Math.PI * 2, seed: randInt(r, 1, 1 << 30), size, green: r() < 0.14, split, bury: randRange(r, 0.04, 0.12) })
    }
  }
  return out
}

function makeSticks(c: Ctx, tier: QualityTier): StickPlacement[] {
  const r = stream(SEED, 'props/sticks')
  const n = tier === 'high' ? 5 : 3
  const out: StickPlacement[] = []
  for (let i = 0; i < n; i++) {
    const length = randRange(r, 0.5, 1.4)
    // 長い物は軸に沿った 3 つの円で確保する
    for (let k = 0; k < 12; k++) {
      const p = nearBand(c, r, r() < 0.55 ? 'new' : 'old', 0.3)
      if (!p) continue
      if (!onBeach(c.field, p[0], p[1], 0.1, 1.8)) continue
      const yaw = r() * Math.PI * 2
      const pts: Array<[number, number]> = [-0.4, 0, 0.4].map((t) => [p[0] + Math.cos(yaw) * length * t, p[1] - Math.sin(yaw) * length * t])
      if (!pts.every(([x, z]) => c.occ.free(x, z, 0.12))) continue
      for (const [x, z] of pts) c.occ.add(x, z, 0.12)
      out.push({ x: p[0], z: p[1], yaw, length, radius: randRange(r, 0.012, 0.03), seed: randInt(r, 1, 1 << 30) })
      break
    }
  }
  return out
}

function makeConchs(c: Ctx, tier: QualityTier): SmallPlacement[] {
  const r = stream(SEED, 'props/conch')
  const n = tier === 'high' ? 3 : 2
  const out: SmallPlacement[] = []
  const fixed: Array<[number, number]> = [[-8.95, -25.7]]
  for (let i = 0; i < n; i++) {
    let p: [number, number] | null = null
    if (i < fixed.length && c.occ.free(fixed[i][0], fixed[i][1], 0.14)) {
      p = fixed[i]
      c.occ.add(p[0], p[1], 0.14)
    } else {
      p = place(c, r, 0.14, () => nearBand(c, r, 'new', 0.3), 0.1, 1.6, 0, 20)
    }
    if (!p) continue
    out.push({ x: p[0], z: p[1], yaw: r() * Math.PI * 2, size: randRange(r, 0.17, 0.22), seed: randInt(r, 1, 1 << 30), bury: randRange(r, 0.08, 0.2), bleach: randRange(r, 0.95, 1.1), band: 'new' })
  }
  return out
}

function makeTidePool(): { urchins: SmallPlacement[]; nerites: ShellPlacement[] } {
  const r = stream(SEED, 'props/tidepool')
  const urchins: SmallPlacement[] = []
  const nu = 3
  for (let i = 0; i < nu; i++) {
    const a = (i / nu) * Math.PI * 2 + r() * 0.8
    const d = randRange(r, 0.25, TIDE_POOL.r * 0.55)
    urchins.push({ x: TIDE_POOL.x + Math.cos(a) * d, z: TIDE_POOL.z + Math.sin(a) * d, yaw: r() * Math.PI * 2, size: randRange(r, 0.16, 0.24), seed: randInt(r, 1, 1 << 30), bury: 0, bleach: 1, band: 'swash' })
  }
  const nerites: ShellPlacement[] = []
  // 縁の一か所に群れる
  const a0 = r() * Math.PI * 2
  for (let i = 0; i < 12; i++) {
    const a = a0 + randGauss(r) * 0.25
    const d = TIDE_POOL.r * randRange(r, 0.82, 1.02)
    nerites.push({
      x: TIDE_POOL.x + Math.cos(a) * d,
      z: TIDE_POOL.z + Math.sin(a) * d,
      yaw: r() * Math.PI * 2,
      size: randRange(r, 0.012, 0.02),
      seed: randInt(r, 1, 1 << 30),
      bury: 0.05,
      bleach: 0.9,
      band: 'swash',
      kind: 'amaobune',
      fragment: 'none',
      condition: 'fresh',
      hole: false,
      concaveUp: false,
      lod: 2,
    })
  }
  return { urchins, nerites }
}

// ---------------------------------------------------------------- まとめ

export function placeProps(field: IslandField, tier: QualityTier): PlacedProps {
  const occ = new Occupancy()
  reserveFixed(occ)
  const wrack = field.wrackPoints(0.25).filter(([x, z]) => wrackWeight(x, z) > 0)
  const old = field.wrackPoints(0.5, true).filter(([x, z]) => wrackWeight(x, z) > 0)
  const c: Ctx = { field, occ, wrack, wrackW: cumulative(wrack), old, oldW: cumulative(old) }

  // 大きな物から先に確保する
  const coconuts = makeCoconuts(c, tier)
  const bottles = makeBottles(c, tier)
  const conchs = makeConchs(c, tier)
  const sticks = makeSticks(c, tier)
  const debris = makeDebris(c, tier)
  const seaweed = makeSeaweed(c, tier)
  const shells = makeShells(c, tier)
  const coral = makeCoral(c, tier)
  const seaGlass = makeSeaGlass(c, tier)
  const { urchins, nerites } = makeTidePool()

  // V07・V06 の近くの貝は細かい形にする
  for (const s of shells) {
    const dV07 = Math.hypot(s.x + 7.2, s.z + 24.8)
    const dV06 = Math.hypot(s.x - 1, s.z + 24.3)
    if (dV07 < 2.4 || dV06 < 2.2) s.lod = 0
    else if (dV07 < 5 || dV06 < 4) s.lod = 1
  }

  const hermitCoconut: CoconutPlacement = {
    x: SHOWCASE.hermitCoconut.x,
    z: SHOWCASE.hermitCoconut.z,
    yaw: 0.7,
    seed: 4242,
    size: 0.27,
    green: false,
    split: true,
    bury: 0.08,
  }

  const at = (kind: PropKind, x: number, z: number, yaw: number, h: number, r: number, seed: number, floating = false): PropPlacement => ({
    kind,
    x,
    y: floating ? 0 : field.meshHeightAt(x, z),
    z,
    yaw,
    scale: 1,
    seed,
    h,
    r,
  })
  const items: PropPlacement[] = [
    at('driftwood', SHOWCASE.driftwood.x, SHOWCASE.driftwood.z, driftwoodYaw(), 0.32, 1.6, 1),
    at('letterBottle', SHOWCASE.letterBottle.x, SHOWCASE.letterBottle.z, 1.1, 0.06, 0.16, 2),
    at('glassFloat', SHOWCASE.glassFloat.x, SHOWCASE.glassFloat.z, 0, 0.13, 0.12, 3),
    at('floatingBottle', SHOWCASE.floatingBottle.x, SHOWCASE.floatingBottle.z, 0.4, 0.06, 0.15, 4, true),
    at('coconutHusk', hermitCoconut.x, hermitCoconut.z, hermitCoconut.yaw, 0.15, 0.16, 5),
    at('tidePoolItem', TIDE_POOL.x, TIDE_POOL.z, 0, 0.05, 0.1, 6),
  ]
  for (const b of bottles) items.push(at('bottle', b.x, b.z, b.yaw, 0.06, 0.15, b.seed))
  for (const k of coconuts) items.push(at('coconut', k.x, k.z, k.yaw, k.size * 0.75 * (1 - k.bury), k.size * 0.5, k.seed))
  for (const s of sticks) items.push(at('stick', s.x, s.z, s.yaw, s.radius * 2, s.length * 0.5, s.seed))
  for (const k of conchs) items.push(at('conch', k.x, k.z, k.yaw, k.size * 0.45, k.size * 0.5, k.seed))
  for (const d of debris) {
    if (d.kind === 'husk') items.push(at('coconutHusk', d.x, d.z, d.yaw, d.size * 0.4, d.size * 0.5, d.seed))
    else if (d.kind === 'spathe') items.push(at('spathe', d.x, d.z, d.yaw, 0.06, d.size * 0.5, d.seed))
    else if (d.kind === 'fruitB') items.push(at('wrack', d.x, d.z, d.yaw, d.size * 0.6, d.size * 0.5, d.seed))
  }
  for (const s of seaweed) items.push(at('seaweed', s.x, s.z, s.yaw, 0.045, s.size * 0.5, s.seed))

  const sh = SHOWCASE
  return {
    items,
    shells,
    coral,
    seaweed,
    debris,
    seaGlass,
    bottles,
    coconuts,
    sticks,
    conchs,
    urchins,
    nerites,
    letterBottle: { x: sh.letterBottle.x, z: sh.letterBottle.z, yaw: 1.1 },
    glassFloat: { x: sh.glassFloat.x, z: sh.glassFloat.z, yaw: 0.3 },
    floatingBottle: { x: sh.floatingBottle.x, z: sh.floatingBottle.z, yaw: 0.4 },
    driftwood: { x: sh.driftwood.x, z: sh.driftwood.z, yaw: driftwoodYaw() },
    hermitCoconut,
  }
}
