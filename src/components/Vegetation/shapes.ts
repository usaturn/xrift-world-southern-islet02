/**
 * 植物の形（Spec §5.H、手続き生成）。形はローカル座標（根元が原点、+Y が上）。
 *
 * - クサトベラ: 暗い緑の塊（内側の葉の陰）の表面に、へら形の葉のロゼットを並べる。上面は陸側（+X）ほど高い（潮風で刈られた形）。
 *   白い半分の花を少し。高さ SHRUB_H、半径 SHRUB_R で作り、配置の高さ・半径へ拡大する。
 * - モンパノキ: 灰色の幹と枝、銀灰色の葉のロゼットの丸い樹冠。高さ HELIO_H。
 * - タコノキ: 枝分かれした幹、支柱根、枝先に螺旋に並ぶ帯状の葉（先が垂れる）と枯れて垂れた葉。高さ PANDAN_H。
 * - 草の株: 細い葉 20〜40 本。根元の暗い緑 → 中ほど #8f9a52 → 先の枯れ色 #c9b98a。
 * - グンバイヒルガオ: 世界座標で 1 つにまとめる（地面に沿うため）。匍匐茎・2 裂の葉・ピンク紫の漏斗状の花。
 */
import { Vector3 } from 'three'
import { SEED, SUN_DIR } from '../../world/constants'
import type { IslandField } from '../../world/islandField'
import type { VegetationPlacement } from '../../world/layout/vegetation'
import { vnoise2 } from '../../world/noise'
import { randRange, stream, type Rng } from '../../world/rng'
import { GeoBuilder, hexToSrgb, mixSrgb, scaleSrgb } from './builder'

export const SHRUB_H = 1.5
export const SHRUB_R = 1.3
export const HELIO_H = 3.8
export const PANDAN_H = 4.5

const UP = new Vector3(0, 1, 0)

/** 葉 1 枚（2 分割の曲がった四角、4 三角形）。o は付け根、dir は葉の向き、axis は葉の表の向き */
function leaf(
  b: GeoBuilder,
  o: Vector3,
  dir: Vector3,
  axis: Vector3,
  L: number,
  W: number,
  color: readonly number[],
  bend: (p: Vector3) => number,
  phase: number,
  droop = 0.35,
): void {
  const side = new Vector3().crossVectors(axis, dir).normalize()
  const nrm = new Vector3().crossVectors(dir, side).normalize()
  const rows: Array<[number, number]> = [
    [0, 0.12],
    [0.55, 0.9],
    [1, 0.5],
  ]
  const ids: number[] = []
  const p = new Vector3()
  const n = new Vector3()
  for (const [t, w] of rows) {
    const lift = L * (0.18 * t - droop * t * t)
    for (const sgn of [-1, 1]) {
      p.copy(o)
        .addScaledVector(dir, L * t)
        .addScaledVector(nrm, lift + Math.abs(sgn) * 0.12 * W * t)
        .addScaledVector(side, sgn * 0.5 * W * w)
      n.copy(nrm).addScaledVector(side, sgn * 0.25).normalize()
      const c = mixSrgb(scaleSrgb(color, 0.9), scaleSrgb(color, 1.08), t)
      ids.push(b.vert(p, n, c, [bend(p), t, phase]))
    }
  }
  b.quad(ids[0], ids[2], ids[3], ids[1])
  b.quad(ids[2], ids[4], ids[5], ids[3])
}

/** 凹凸のある楕円体の塊（葉の陰の内側）。top(x) で上面の高さを変える */
function blob(
  b: GeoBuilder,
  c: Vector3,
  rx: number,
  ry: number,
  rz: number,
  seg: [number, number],
  color: readonly number[],
  bend: (p: Vector3) => number,
  seed: number,
  lean = 0,
): Array<{ p: Vector3; n: Vector3 }> {
  const [nu, nv] = seg
  const base = b.count
  const surf: Array<{ p: Vector3; n: Vector3 }> = []
  for (let j = 0; j <= nv; j++) {
    const v = j / nv
    const phi = -Math.PI / 2 + v * Math.PI
    for (let i = 0; i <= nu; i++) {
      const u = i / nu
      const th = u * Math.PI * 2
      const n = new Vector3(Math.cos(phi) * Math.cos(th), Math.sin(phi), Math.cos(phi) * Math.sin(th))
      const k = 1 + 0.18 * (vnoise2(n.x * 2.2 + seed, n.z * 2.2 + n.y * 1.7) * 2 - 1)
      const p = new Vector3(c.x + rx * n.x * k, c.y + ry * n.y * k, c.z + rz * n.z * k)
      p.x += lean * (p.y - c.y + ry)
      if (p.y < 0.02) p.y = 0.02
      const ao = 0.55 + 0.45 * Math.max(0, n.y * 0.5 + 0.5)
      // 法線を揺らして、なめらかな球のつやに見えないようにする（葉の陰のまだら）
      const jn = new Vector3(
        n.x + 0.7 * (vnoise2(p.x * 9 + seed, p.y * 9) - 0.5),
        n.y + 0.7 * (vnoise2(p.y * 9 + 3.3, p.z * 9 + seed) - 0.5),
        n.z + 0.7 * (vnoise2(p.z * 9 + 7.1, p.x * 9) - 0.5),
      ).normalize()
      b.vert(p, jn, scaleSrgb(color, ao), [bend(p), 0, 0])
      surf.push({ p, n })
    }
  }
  for (let j = 0; j < nv; j++) {
    for (let i = 0; i < nu; i++) {
      const a = base + j * (nu + 1) + i
      const d = a + nu + 1
      b.quad(a, d, d + 1, a + 1)
    }
  }
  return surf
}

/** ロゼット（葉を放射状に 6〜9 枚） */
function rosette(
  b: GeoBuilder,
  r: Rng,
  o: Vector3,
  axis: Vector3,
  nLeaves: number,
  L: number,
  W: number,
  colorOf: () => readonly number[],
  bend: (p: Vector3) => number,
  tilt: number,
  droop = 0.35,
): void {
  const t1 = new Vector3().crossVectors(axis, Math.abs(axis.y) > 0.9 ? new Vector3(1, 0, 0) : UP).normalize()
  const t2 = new Vector3().crossVectors(axis, t1).normalize()
  const a0 = r() * Math.PI * 2
  for (let k = 0; k < nLeaves; k++) {
    const a = a0 + (k / nLeaves) * Math.PI * 2 + randRange(r, -0.2, 0.2)
    const radial = new Vector3().copy(t1).multiplyScalar(Math.cos(a)).addScaledVector(t2, Math.sin(a))
    const tl = tilt + randRange(r, -0.2, 0.2)
    const dir = new Vector3().copy(axis).multiplyScalar(Math.cos(tl)).addScaledVector(radial, Math.sin(tl)).normalize()
    const sc = randRange(r, 0.8, 1.15)
    leaf(b, o, dir, axis, L * sc, W * sc, colorOf(), bend, r(), droop)
  }
}

// ---------------------------------------------------------------- クサトベラ

const SCAEVOLA_LEAF = [hexToSrgb('#7a9a3a'), hexToSrgb('#a4b84a'), hexToSrgb('#86a440')]
const SCAEVOLA_CORE = hexToSrgb('#2c4220')

/** 葉（つやあり）と内側の塊（つや無し、別の材質）を分けて返す */
export function buildScaevola(variant: number): { leaves: GeoBuilder; core: GeoBuilder } {
  const r = stream(SEED, `veg/shape/scaevola/${variant}`)
  const b = new GeoBuilder()
  const coreB = new GeoBuilder()
  const H = SHRUB_H
  const R = SHRUB_R
  const bend = (p: Vector3) => Math.min(1, Math.max(0, p.y / H)) ** 1.5
  // 内側の塊: 陸側（+X）ほど高い
  const core = blob(coreB, new Vector3(0.05, H * 0.42, 0), R * 0.68, H * 0.4, R * 0.66, [12, 7], SCAEVOLA_CORE, bend, variant * 7.3, 0.12)
  // ロゼット: 塊の表面（下の縁を除く）の少し外（葉が塊に埋もれないように）
  const cands = core.filter((s) => s.n.y > -0.55)
  const nRos = 120
  for (let k = 0; k < nRos; k++) {
    const s = cands[Math.floor(r() * cands.length)]
    const o = s.p.clone().addScaledVector(s.n, randRange(r, 0.06, 0.14))
    // 陸側（+X）ほど上面を少し持ち上げる（刈られた斜面）
    o.y += 0.08 * (o.x / R) * Math.max(0, s.n.y)
    const axis = s.n.clone().multiplyScalar(0.55).addScaledVector(UP, 0.65).normalize()
    const rr = Math.hypot(o.x, o.z) / R
    const ao = (0.45 + 0.55 * Math.min(1, rr) ** 1.5) * (0.6 + 0.4 * Math.min(1, o.y / H))
    const aoK = Math.min(1, ao + 0.25)
    rosette(b, r, o, axis, 7 + Math.floor(r() * 4), 0.21, 0.08, () => scaleSrgb(SCAEVOLA_LEAF[Math.floor(r() * 3)], aoK * randRange(r, 0.9, 1.08)), bend, 0.95, 0.18)
    // 白い半分の花（ロゼットの中心に小さな扇）
    if (r() < 0.35) halfFlower(b, r, o.clone().addScaledVector(axis, 0.04), axis, bend)
  }
  return { leaves: b, core: coreB }
}

function halfFlower(b: GeoBuilder, r: Rng, o: Vector3, axis: Vector3, bend: (p: Vector3) => number): void {
  const white = hexToSrgb('#f4f1e6')
  const t1 = new Vector3().crossVectors(axis, Math.abs(axis.y) > 0.9 ? new Vector3(1, 0, 0) : UP).normalize()
  const t2 = new Vector3().crossVectors(axis, t1).normalize()
  const a0 = r() * Math.PI * 2
  const c = b.vert(o, axis, scaleSrgb(white, 0.85), [bend(o), 0.3, 0])
  const ids: number[] = []
  for (let k = 0; k <= 4; k++) {
    const a = a0 + (k / 4) * Math.PI
    const p = o.clone().addScaledVector(t1, Math.cos(a) * 0.022).addScaledVector(t2, Math.sin(a) * 0.022).addScaledVector(axis, 0.006)
    ids.push(b.vert(p, axis, white, [bend(p), 0.6, 0.5]))
  }
  for (let k = 0; k < 4; k++) b.tri(c, ids[k], ids[k + 1])
}

// ---------------------------------------------------------------- モンパノキ

const HELIO_LEAF = [hexToSrgb('#a9b5a0'), hexToSrgb('#97a68e'), hexToSrgb('#b8c2ae')]
const HELIO_CORE = hexToSrgb('#4f5b47')
const BARK_GRAY = hexToSrgb('#7d766c')

export function buildHeliotrope(variant: number): GeoBuilder {
  const r = stream(SEED, `veg/shape/heliotrope/${variant}`)
  const b = new GeoBuilder()
  const H = HELIO_H
  const bend = (p: Vector3) => Math.min(1, Math.max(0, p.y / H)) ** 2 * 0.8
  // 幹と枝
  const fork = new Vector3(randRange(r, -0.15, 0.15), 1.1, randRange(r, -0.15, 0.15))
  b.tube([new Vector3(0, -0.1, 0), new Vector3(0.05, 0.6, 0), fork], [0.14, 0.12, 0.1], 7, scaleSrgb(BARK_GRAY, 0.8), BARK_GRAY, (i) => (i === 2 ? bend(fork) : 0))
  const nBr = 4
  for (let k = 0; k < nBr; k++) {
    const a = (k / nBr) * Math.PI * 2 + r()
    const end = new Vector3(Math.cos(a) * randRange(r, 0.8, 1.2), randRange(r, 2.2, 2.8), Math.sin(a) * randRange(r, 0.8, 1.2))
    const mid = fork.clone().lerp(end, 0.5)
    mid.y += 0.15
    b.tube([fork, mid, end], [0.08, 0.06, 0.035], 5, BARK_GRAY, scaleSrgb(BARK_GRAY, 1.1), (i) => bend(i === 0 ? fork : i === 1 ? mid : end))
  }
  const core = blob(b, new Vector3(0, H * 0.68, 0), 1.75, 1.05, 1.7, [12, 7], HELIO_CORE, bend, variant * 5.1)
  const cands = core.filter((s) => s.n.y > -0.35)
  for (let k = 0; k < 64; k++) {
    const s = cands[Math.floor(r() * cands.length)]
    const o = s.p.clone().addScaledVector(s.n, 0.04)
    const axis = s.n.clone().multiplyScalar(0.6).addScaledVector(UP, 0.5).normalize()
    const ao = 0.65 + 0.35 * Math.max(0, s.n.y)
    rosette(b, r, o, axis, 7 + Math.floor(r() * 3), 0.2, 0.075, () => scaleSrgb(HELIO_LEAF[Math.floor(r() * 3)], ao * randRange(r, 0.92, 1.06)), bend, 1.0)
  }
  return b
}

// ---------------------------------------------------------------- タコノキ

const PANDAN_LEAF = [hexToSrgb('#55782c'), hexToSrgb('#6a8c36'), hexToSrgb('#4c6d28')]
const PANDAN_DEAD = hexToSrgb('#9c8352')
const PANDAN_BARK = hexToSrgb('#8a7c68')

export function buildPandanus(variant: number): GeoBuilder {
  const r = stream(SEED, `veg/shape/pandanus/${variant}`)
  const b = new GeoBuilder()
  const H = PANDAN_H
  const bend = (p: Vector3) => Math.min(1, Math.max(0, p.y / H)) ** 2 * 0.7
  const lean = new Vector3(randRange(r, -0.3, 0.3), 0, randRange(r, -0.3, 0.3))
  const forkY = randRange(r, 1.8, 2.3)
  const fork = new Vector3(lean.x * forkY * 0.3, forkY, lean.z * forkY * 0.3)
  const trunkPts = [new Vector3(0, 0.6, 0), new Vector3(fork.x * 0.5, forkY * 0.6, fork.z * 0.5), fork]
  b.tube(trunkPts, [0.12, 0.11, 0.1], 7, PANDAN_BARK, scaleSrgb(PANDAN_BARK, 1.05), (i) => bend(trunkPts[i]))
  // 支柱根: 幹の 0.5〜1.2 m から地面へ
  const nRoots = 7 + Math.floor(r() * 3)
  for (let k = 0; k < nRoots; k++) {
    const a = (k / nRoots) * Math.PI * 2 + randRange(r, -0.2, 0.2)
    const y0 = randRange(r, 0.6, 1.3)
    const top = new Vector3(Math.cos(a) * 0.08, y0, Math.sin(a) * 0.08)
    const spread = randRange(r, 0.5, 1.0)
    const foot = new Vector3(Math.cos(a) * spread, -0.15, Math.sin(a) * spread)
    const mid = top.clone().lerp(foot, 0.5)
    mid.x += Math.cos(a) * 0.12
    mid.z += Math.sin(a) * 0.12
    mid.y += 0.08
    b.tube([top, mid, foot], [0.04, 0.045, 0.05], 5, scaleSrgb(PANDAN_BARK, 1.05), scaleSrgb(PANDAN_BARK, 0.85), () => 0)
  }
  // 枝と樹冠
  const nBr = 2 + (variant % 2)
  for (let k = 0; k < nBr; k++) {
    const a = (k / nBr) * Math.PI * 2 + r() * 1.2
    const tip = new Vector3(fork.x + Math.cos(a) * randRange(r, 0.7, 1.2), randRange(r, 3.1, 3.8), fork.z + Math.sin(a) * randRange(r, 0.7, 1.2))
    const mid = fork.clone().lerp(tip, 0.5)
    mid.y -= 0.1
    b.tube([fork, mid, tip], [0.08, 0.065, 0.055], 6, PANDAN_BARK, scaleSrgb(PANDAN_BARK, 1.1), (i) => bend(i === 0 ? fork : i === 1 ? mid : tip))
    crown(b, r, tip, bend)
  }
  return b
}

/** タコノキの樹冠: 螺旋に並ぶ帯状の葉（上へ伸びて先が垂れる）と枯れて垂れた葉 */
function crown(b: GeoBuilder, r: Rng, o: Vector3, bend: (p: Vector3) => number): void {
  const n = 44
  const golden = 2.39996
  for (let k = 0; k < n; k++) {
    const a = k * golden + r() * 0.2
    const up = 0.3 + 1.3 * (k / n) + randRange(r, -0.1, 0.1) // 0 = 真上、大きいほど横へ
    const L = randRange(r, 1.15, 1.7)
    strap(b, o, a, up, L, 0.09, PANDAN_LEAF[Math.floor(r() * 3)], bend, r(), 0.9)
  }
  for (let k = 0; k < 5; k++) {
    const a = r() * Math.PI * 2
    strap(b, o.clone().add(new Vector3(0, -0.12, 0)), a, randRange(r, 2.4, 2.9), randRange(r, 0.8, 1.1), 0.06, PANDAN_DEAD, bend, r(), 0.2)
  }
}

/** 帯状の葉（5 区間）。a は方位、up は真上からの角度、curl は先の垂れの強さ */
function strap(
  b: GeoBuilder,
  o: Vector3,
  a: number,
  up: number,
  L: number,
  W: number,
  color: readonly number[],
  bend: (p: Vector3) => number,
  phase: number,
  curl: number,
): void {
  const seg = 5
  const radial = new Vector3(Math.cos(a), 0, Math.sin(a))
  const side = new Vector3(-Math.sin(a), 0, Math.cos(a))
  const p = o.clone()
  const ids: number[] = []
  const n = new Vector3()
  for (let i = 0; i <= seg; i++) {
    const t = i / seg
    const ang = up + curl * t * t * 1.6
    const dir = new Vector3().copy(radial).multiplyScalar(Math.sin(ang)).addScaledVector(UP, Math.cos(ang))
    n.copy(dir).cross(side).normalize()
    if (n.y < 0) n.negate()
    const w = W * (t < 0.15 ? 0.6 + 2.6 * t : 1 - 0.85 * (t - 0.15) / 0.85)
    const c = mixSrgb(scaleSrgb(color, 0.85), scaleSrgb(color, 1.1), t)
    const sw: [number, number, number] = [bend(p), t * t, phase]
    ids.push(b.vert(p.clone().addScaledVector(side, -w * 0.5), n, c, sw))
    ids.push(b.vert(p.clone().addScaledVector(side, w * 0.5).addScaledVector(n, 0.012), n, c, sw))
    p.addScaledVector(dir, L / seg)
  }
  for (let i = 0; i < seg; i++) b.quad(ids[2 * i], ids[2 * i + 2], ids[2 * i + 3], ids[2 * i + 1])
}

// ---------------------------------------------------------------- 草の株

const GRASS_BASE = hexToSrgb('#5d6a32')
const GRASS_MID = hexToSrgb('#8f9a52')
const GRASS_TIP = hexToSrgb('#c9b98a')

export function buildGrassTuft(variant: number): GeoBuilder {
  const r = stream(SEED, `veg/shape/grass/${variant}`)
  const b = new GeoBuilder()
  const nBl = 22 + Math.floor(r() * 16)
  const p = new Vector3()
  const n = new Vector3()
  for (let k = 0; k < nBl; k++) {
    const a = r() * Math.PI * 2
    const rr = Math.sqrt(r()) * 0.07
    const base = new Vector3(Math.cos(a) * rr, -0.01, Math.sin(a) * rr)
    const out = new Vector3(Math.cos(a), 0, Math.sin(a))
    const side = new Vector3(-Math.sin(a), 0, Math.cos(a))
    const h = randRange(r, 0.1, 0.3)
    const lean = randRange(r, 0.15, 0.7)
    const w = randRange(r, 0.006, 0.01)
    const ph = r()
    const dry = r() < 0.2 ? 0.5 : 0
    const ids: number[] = []
    const rows: Array<[number, number]> = [
      [0, 1],
      [0.55, 0.7],
      [1, 0],
    ]
    for (const [t, wk] of rows) {
      p.copy(base).addScaledVector(UP, h * t * (1 - 0.25 * lean * t)).addScaledVector(out, h * lean * t * t)
      n.copy(UP).multiplyScalar(0.75).addScaledVector(out, 0.35).normalize()
      const c = t < 0.55 ? mixSrgb(GRASS_BASE, GRASS_MID, t / 0.55) : mixSrgb(GRASS_MID, GRASS_TIP, Math.min(1, (t - 0.55) / 0.45 + dry))
      const sw: [number, number, number] = [t * t, 0, ph]
      if (wk > 0) {
        ids.push(b.vert(p.clone().addScaledVector(side, -w * wk), n, c, sw))
        ids.push(b.vert(p.clone().addScaledVector(side, w * wk), n, c, sw))
      } else ids.push(b.vert(p, n, c, sw))
    }
    b.quad(ids[0], ids[2], ids[3], ids[1])
    b.tri(ids[2], ids[4], ids[3])
  }
  return b
}

// ---------------------------------------------------------------- グンバイヒルガオ（世界座標）

const MG_LEAF = [hexToSrgb('#4e7a2c'), hexToSrgb('#5f8a32'), hexToSrgb('#6b9636')]
const MG_STEM = hexToSrgb('#7b5a46')
const MG_FLOWER = hexToSrgb('#c2418e')
const MG_THROAT = hexToSrgb('#6e1d4a')

export function buildMorningGlory(field: IslandField, items: readonly VegetationPlacement[]): GeoBuilder {
  const b = new GeoBuilder()
  const sun = new Vector3(SUN_DIR[0], SUN_DIR[1], SUN_DIR[2])
  for (const it of items) {
    if (it.kind !== 'morningGlory') continue
    const r = stream(SEED, `veg/mg/${it.seed}`)
    const step = 0.13
    const nStep = Math.max(4, Math.floor(it.scale / step))
    let hd = it.yaw
    let x = it.x
    let z = it.z
    let prevL = -1
    let prevR = -1
    let side = 1
    for (let i = 0; i <= nStep; i++) {
      const y = field.meshHeightAt(x, z) + 0.012
      const dir = new Vector3(Math.cos(hd), 0, Math.sin(hd))
      const sd = new Vector3(-Math.sin(hd), 0, Math.cos(hd))
      const c = new Vector3(x, y, z)
      // 茎（地面に沿う細い帯）
      const l = b.vert(c.clone().addScaledVector(sd, -0.005), UP, MG_STEM, [0, 0, 0])
      const rr = b.vert(c.clone().addScaledVector(sd, 0.005), UP, MG_STEM, [0, 0, 0])
      if (prevL >= 0) b.quad(prevL, l, rr, prevR)
      prevL = l
      prevR = rr
      // 葉（交互に、葉柄で 5〜12 cm 立つ）
      if (i > 0 && r() < 0.85) {
        side = -side
        const off = randRange(r, 0.03, 0.07)
        const lift = randRange(r, 0.05, 0.12) * (0.6 + 0.4 * (1 - i / nStep))
        const lp = c.clone().addScaledVector(sd, side * off).add(new Vector3(0, lift, 0))
        // 葉柄
        const pa = b.vert(c, UP, MG_STEM, [0, 0, 0])
        const pb = b.vert(c.clone().addScaledVector(dir, 0.006), UP, MG_STEM, [0, 0, 0])
        const pc = b.vert(lp, UP, MG_STEM, [0, 0.6, 0])
        b.tri(pa, pb, pc)
        const ld = new Vector3().copy(sd).multiplyScalar(side * 0.7).addScaledVector(dir, 0.5).normalize()
        const tiltUp = new Vector3(0, 1, 0).addScaledVector(ld, 0.35).addScaledVector(sun, 0.25).normalize()
        const sz = randRange(r, 0.08, 0.12) * (0.75 + 0.25 * (1 - i / nStep))
        goatLeaf(b, lp, ld, tiltUp, sz, MG_LEAF[Math.floor(r() * 3)], r())
      }
      // 花
      if (i > 2 && i % 4 === 3 && r() < 0.7) {
        const fp = c.clone().addScaledVector(sd, -side * 0.05).add(new Vector3(0, randRange(r, 0.05, 0.09), 0))
        const fa = new Vector3(0, 1, 0).addScaledVector(sun, 0.4).addScaledVector(sd, -side * 0.3).normalize()
        funnel(b, fp, fa, randRange(r, 0.03, 0.04), r())
      }
      hd += (vnoise2(i * 0.15 + it.seed * 1e-6, 4.4) - 0.5) * 0.35
      x += Math.cos(hd) * step
      z += Math.sin(hd) * step
    }
  }
  return b
}

/** 2 裂の葉（グンバイの形）。o は付け根、dir は葉の向き、up は葉の表の向き */
function goatLeaf(b: GeoBuilder, o: Vector3, dir: Vector3, up: Vector3, s: number, color: readonly number[], phase: number): void {
  const side = new Vector3().crossVectors(up, dir).normalize()
  const fwd = new Vector3().crossVectors(side, up).normalize()
  const pt = (sx: number, fz: number, lift: number) => o.clone().addScaledVector(side, sx * s).addScaledVector(fwd, fz * s).addScaledVector(up, lift * s)
  const c0 = scaleSrgb(color, 0.85)
  const base = b.vert(o, up, c0, [0, 0, phase])
  const ls = b.vert(pt(-0.5, 0.42, 0.08), up, color, [0, 0.6, phase])
  const lt = b.vert(pt(-0.33, 1.0, 0.02), up, color, [0, 1, phase])
  const notch = b.vert(pt(0, 0.78, 0.06), up, color, [0, 0.8, phase])
  const rt = b.vert(pt(0.33, 1.0, 0.02), up, color, [0, 1, phase])
  const rs = b.vert(pt(0.5, 0.42, 0.08), up, color, [0, 0.6, phase])
  b.tri(base, lt, ls)
  b.tri(base, notch, lt)
  b.tri(base, rt, notch)
  b.tri(base, rs, rt)
}

/** 漏斗状の花（6 角）。o は付け根、axis は開く向き */
function funnel(b: GeoBuilder, o: Vector3, axis: Vector3, rad: number, phase: number): void {
  const t1 = new Vector3().crossVectors(axis, Math.abs(axis.y) > 0.9 ? new Vector3(1, 0, 0) : UP).normalize()
  const t2 = new Vector3().crossVectors(axis, t1).normalize()
  const c = b.vert(o, axis, MG_THROAT, [0, 0.3, phase])
  const ids: number[] = []
  for (let k = 0; k < 6; k++) {
    const a = (k / 6) * Math.PI * 2
    const rim = o.clone().addScaledVector(axis, rad * 1.1).addScaledVector(t1, Math.cos(a) * rad).addScaledVector(t2, Math.sin(a) * rad)
    const n = new Vector3().subVectors(rim, o).normalize().add(axis).normalize()
    ids.push(b.vert(rim, n, MG_FLOWER, [0, 0.5, phase]))
  }
  for (let k = 0; k < 6; k++) b.tri(c, ids[k], ids[(k + 1) % 6])
}
