/**
 * 植物の配置（Spec §3.4・§5.H）。placeVegetation は純粋関数（同じ tier からは同じ一覧。tier ごとにキャッシュする）。
 * D の地面のマスク（腐植・風下・空の見え方）と A の当たりも読むので、各項目に高さ h と半径 r を持たせる。
 *
 * - クサトベラ（scaevola）: 植生の帯 d ∈ [15, 24] に生け垣の塊。ノイズで 60〜90 % の被覆、スポーンの通路 x ∈ [−4, 6]
 *   と岩の岬は避ける。高さは d = 15 の 0.8 m から d = 22 の 2.2 m へ。yaw は陸へ向けた向き（形は +X へ傾く）。
 * - タコノキ（pandanus）・モンパノキ（heliotrope）: 植生の縁と内陸の明るい所（ヤシから離す）。
 * - グンバイヒルガオ（morningGlory）: 砂の小山（hummocks）から海へ伸びる匍匐茎。scale が長さ（m）、yaw が伸びる向き。
 *   地面のマスクの風下の尾が大きくならないよう r は小さく持つ。
 * - 草は数が多く地面のマスクには要らないので、placeGrass で別に返す（placeVegetation には入れない）。
 */
import { SEED } from '../constants'
import { pointAtShoreDistance as pointAt, shoreParam, type IslandField } from '../islandField'
import { vnoise2 } from '../noise'
import type { QualityTier } from '../quality'
import { randRange, stream } from '../rng'
import { OUTCROP, SPAWN_CORRIDOR_X } from './core'
import { palmRoots } from './palms'

export type VegetationKind = 'scaevola' | 'pandanus' | 'heliotrope' | 'morningGlory' | 'grass' | 'fern'

export interface VegetationPlacement {
  kind: VegetationKind
  x: number
  y: number
  z: number
  yaw: number
  scale: number
  seed: number
  /** 高さ（m）と半径（m） */
  h: number
  r: number
  /** 当たりを持つ（低木の幹など） */
  solid: boolean
}

export interface PlacedVegetation {
  items: VegetationPlacement[]
}

/** 陸へ向かう水平の向き（shoreParam の勾配） */
function landward(x: number, z: number): [number, number] {
  const e = 0.75
  const gx = shoreParam(x + e, z) - shoreParam(x - e, z)
  const gz = shoreParam(x, z + e) - shoreParam(x, z - e)
  const l = Math.hypot(gx, gz)
  if (l < 1e-6) {
    const r = Math.hypot(x, z) || 1
    return [-x / r, -z / r]
  }
  return [gx / l, gz / l]
}

/** 向き (dx, dz) を、形の +X がその向きを指す yaw（+Y まわり）にする */
function yawToward(dx: number, dz: number): number {
  return Math.atan2(-dz, dx)
}

function inCorridor(x: number, z: number): boolean {
  return z < -4 && x > SPAWN_CORRIDOR_X[0] - 1 && x < SPAWN_CORRIDOR_X[1] + 1
}

function nearOutcrop(x: number, z: number, margin: number): boolean {
  return Math.hypot(x - OUTCROP.x, z - OUTCROP.z) < OUTCROP.r + margin
}

function nearPalm(x: number, z: number, minDist: number): boolean {
  for (const p of palmRoots()) if (Math.hypot(x - p.x, z - p.z) < minDist + p.r) return true
  return false
}

const cache = new Map<QualityTier, PlacedVegetation>()

export function placeVegetation(field: IslandField, tier: QualityTier): PlacedVegetation {
  const hit = cache.get(tier)
  if (hit) return hit
  const items: VegetationPlacement[] = []
  const low = tier === 'low'
  const ground = (x: number, z: number) => field.meshHeightAt(x, z)

  // ---- クサトベラの生け垣 ----
  {
    const r = stream(SEED, 'veg/scaevola')
    const want = low ? 45 : 95
    const placed: Array<[number, number, number]> = []
    let tries = 0
    while (placed.length < want && tries < 4000) {
      tries++
      const th = randRange(r, -Math.PI, Math.PI)
      const u = r()
      const d = 15 + 9 * u * u
      const [x, z] = pointAt(th, d)
      if (inCorridor(x, z) || nearOutcrop(x, z, 3) || nearPalm(x, z, 1.2)) continue
      // 被覆 60〜90 %: 汀線に沿うノイズで切れ目を作る
      const cover = vnoise2(th * 9 + 3.1, 1.7) * 0.6 + vnoise2(th * 23, 5.3) * 0.4
      if (cover < 0.42) continue
      const hgt = 0.8 + 1.4 * smooth(15, 22, d) * randRange(r, 0.8, 1.1)
      const rad = 0.55 * hgt + randRange(r, 0.45, 0.75)
      let clash = false
      for (const [px, pz, pr] of placed) if (Math.hypot(x - px, z - pz) < 0.55 * (rad + pr)) clash = true
      if (clash) continue
      placed.push([x, z, rad])
      const [lx, lz] = landward(x, z)
      items.push({
        kind: 'scaevola',
        x,
        y: ground(x, z),
        z,
        yaw: yawToward(lx, lz) + randRange(r, -0.25, 0.25),
        scale: hgt,
        seed: Math.floor(r() * 1e9),
        h: hgt,
        r: rad,
        solid: hgt > 1,
      })
    }
  }

  // ---- タコノキ ----
  {
    const r = stream(SEED, 'veg/pandanus')
    const want = low ? 3 : 5
    const ths = [-2.15, -0.95, 0.55, 1.75, 2.75]
    for (let i = 0; i < want; i++) {
      for (let k = 0; k < 40; k++) {
        const th = ths[i] + randRange(r, -0.25, 0.25)
        const d = randRange(r, 17, 25)
        const [x, z] = pointAt(th, d)
        if (inCorridor(x, z) || nearOutcrop(x, z, 3) || nearPalm(x, z, 3.5)) continue
        const hgt = randRange(r, 3.5, 5.5)
        items.push({ kind: 'pandanus', x, y: ground(x, z), z, yaw: randRange(r, 0, Math.PI * 2), scale: hgt / 4.5, seed: i, h: hgt, r: 0.45 * hgt, solid: true })
        break
      }
    }
  }

  // ---- モンパノキ（北と西の帯） ----
  {
    const r = stream(SEED, 'veg/heliotrope')
    const want = low ? 4 : 8
    let n = 0
    for (let k = 0; k < 400 && n < want; k++) {
      const th = randRange(r, 1.2, 3.5)
      const d = randRange(r, 15, 23)
      const [x, z] = pointAt(th, d)
      if (nearPalm(x, z, 3) || nearOutcrop(x, z, 3)) continue
      let clash = false
      for (const it of items) if (it.kind !== 'scaevola' && Math.hypot(x - it.x, z - it.z) < 6) clash = true
      if (clash) continue
      const hgt = randRange(r, 3, 4.6)
      items.push({ kind: 'heliotrope', x, y: ground(x, z), z, yaw: randRange(r, 0, Math.PI * 2), scale: hgt / 3.8, seed: n, h: hgt, r: 0.5 * hgt, solid: true })
      n++
    }
  }

  // ---- グンバイヒルガオ（砂の小山から海へ） ----
  {
    const r = stream(SEED, 'veg/morningGlory')
    const want = low ? 20 : 40
    const hum = field.hummocks.filter((h) => !inCorridor(h.x, h.z) && !nearOutcrop(h.x, h.z, 2))
    let n = 0
    for (let k = 0; k < want * 4 && n < want && hum.length > 0; k++) {
      const m = hum[k % hum.length]
      const [lx, lz] = landward(m.x, m.z)
      const a = Math.atan2(-lz, -lx) + randRange(r, -0.9, 0.9)
      const x = m.x + randRange(r, -0.5, 0.5)
      const z = m.z + randRange(r, -0.5, 0.5)
      // 海側の d = 9 で止まる長さ
      const d0 = shoreParam(x, z)
      const len = Math.max(2.5, Math.min(randRange(r, 3, 10), (d0 - 8.5) * 1.6))
      items.push({ kind: 'morningGlory', x, y: ground(x, z), z, yaw: a, scale: len, seed: Math.floor(r() * 1e9), h: 0.15, r: 0.35, solid: false })
      n++
    }
  }

  const out = { items }
  cache.set(tier, out)
  return out
}

export interface GrassPlacement {
  x: number
  y: number
  z: number
  yaw: number
  scale: number
  /** 0..1 の色の揺らぎ */
  tint: number
}

const grassCache = new Map<QualityTier, GrassPlacement[]>()

/** 草の株（d ≥ 14、ノイズで密度、ヤシの真下は薄く、砂の小山の周りに寄せる） */
export function placeGrass(field: IslandField, tier: QualityTier): GrassPlacement[] {
  const hit = grassCache.get(tier)
  if (hit) return hit
  const r = stream(SEED, 'veg/grass')
  const want = tier === 'low' ? 250 : 600
  const out: GrassPlacement[] = []
  const roots = palmRoots()
  for (let k = 0; k < 40000 && out.length < want; k++) {
    const x = randRange(r, -72, 60)
    const z = randRange(r, -32, 36)
    const d = shoreParam(x, z)
    let nearHum = false
    for (const h of field.hummocks) if (Math.hypot(x - h.x, z - h.z) < 2.5) nearHum = true
    if (d < (nearHum ? 9 : 13.5)) continue
    if (nearOutcrop(x, z, 1)) continue
    if (inCorridor(x, z) && d < 20) continue
    let p = 0.25 + 0.75 * smooth(0.35, 0.7, vnoise2(x / 6 + 11.3, z / 6 - 4.1))
    if (nearHum) p = Math.max(p, 0.9)
    for (const pr of roots) if (Math.hypot(x - pr.x, z - pr.z) < 1.2) p *= 0.3
    if (r() > p) continue
    out.push({ x, y: field.meshHeightAt(x, z), z, yaw: randRange(r, 0, Math.PI * 2), scale: randRange(r, 0.7, 1.35), tint: r() })
  }
  grassCache.set(tier, out)
  return out
}

function smooth(e0: number, e1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)))
  return t * t * (3 - 2 * t)
}
