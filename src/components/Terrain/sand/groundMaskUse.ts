/**
 * 地面のマスクを焼いて GLOBAL_UNIFORMS.uGroundMask に入れる（Spec §5.D）。地形の材質が作られたときに acquire し、
 * 材質の dispose で release する。使う材質が 0 になったら（次のタスクで数え直してから）既定値へ戻して dispose する。
 *
 * 入力: ヤシの樹冠（palmCrowns）・低木（placeVegetation の scaevola・pandanus・heliotrope・fern）・
 * 風下の尾を作る物（placeProps・placeVegetation の全部・ヤシの根元・岬の岩・ビーチロック）。
 * 配置の関数は純粋関数なので、焼く順番は G・H・E の部品の描画と関係しない。
 */
import type { DataTexture } from 'three'
import { DEFAULT_GROUND_MASK, bakeGroundMask, type GroundDisc, type GroundMaskSources } from '../../../world/groundMask'
import { reportOnce } from '../../../world/debug'
import { getIslandField, type IslandField } from '../../../world/islandField'
import { BEACH_ROCKS, ROCKS } from '../../../world/layout/core'
import { palmCrowns, palmRoots } from '../../../world/layout/palms'
import { placeProps } from '../../../world/layout/props'
import { placeVegetation } from '../../../world/layout/vegetation'
import type { QualityTier } from '../../../world/quality'
import { GLOBAL_UNIFORMS } from '../../../world/uniforms'

const SHRUBS = new Set(['scaevola', 'pandanus', 'heliotrope', 'fern'])

function collect(field: IslandField, tier: QualityTier): GroundMaskSources {
  const crowns: GroundDisc[] = palmCrowns().map((c) => ({ x: c.x, z: c.z, r: c.r, h: Math.max(c.y - field.height(c.x, c.z), 0) }))
  const veg = placeVegetation(field, tier).items
  const shrubs: GroundDisc[] = veg.filter((v) => SHRUBS.has(v.kind)).map((v) => ({ x: v.x, z: v.z, r: v.r, h: v.h }))
  const obstacles: GroundDisc[] = []
  // 風下の尾は乾いた砂（遡上の届かない高さ）にだけできる。水に浮かぶ物・遡上の帯の物は入れない
  const dry = (x: number, z: number) => field.height(x, z) > 0.6
  for (const p of placeProps(field, tier).items) if (dry(p.x, p.z)) obstacles.push({ x: p.x, z: p.z, r: p.r, h: p.h })
  for (const v of veg) if (dry(v.x, v.z)) obstacles.push({ x: v.x, z: v.z, r: v.r, h: v.h })
  for (const r of palmRoots()) obstacles.push({ x: r.x, z: r.z, r: r.r, h: 2 })
  for (const r of ROCKS) {
    if (tier === 'low' && !r.low) continue
    obstacles.push({ x: r.x, z: r.z, r: 0.5 * Math.max(r.size[0], r.size[2]), h: r.size[1] * (1 - r.bury) })
  }
  for (const b of BEACH_ROCKS) {
    if (tier === 'low' && !b.low) continue
    obstacles.push({ x: b.x, z: b.z, r: 0.25 * (b.length + b.width), h: b.thickness })
  }
  return { crowns, shrubs, obstacles }
}

interface Bake {
  tier: QualityTier
  tex: DataTexture | null
  aborted: boolean
}

let current: Bake | null = null
let users = 0
let releaseTimer: ReturnType<typeof setTimeout> | null = null

function drop(): void {
  if (!current) return
  current.aborted = true
  if (current.tex) {
    if (GLOBAL_UNIFORMS.uGroundMask.value === current.tex) GLOBAL_UNIFORMS.uGroundMask.value = DEFAULT_GROUND_MASK
    current.tex.dispose()
  }
  current = null
}

function start(tier: QualityTier): void {
  const field = getIslandField()
  if (!field) {
    reportOnce('groundMask:noField', '[terrain] ground mask: the island field is not ready; keeping the default mask.')
    return
  }
  const job: Bake = { tier, tex: null, aborted: false }
  current = job
  bakeGroundMask(() => collect(field, tier), () => job.aborted)
    .then((tex) => {
      if (!tex || job.aborted) return
      job.tex = tex
      GLOBAL_UNIFORMS.uGroundMask.value = tex
    })
    .catch((error: unknown) => {
      reportOnce('groundMask:bake', '[terrain] ground mask bake failed; keeping the default mask.', error)
    })
}

function release(): void {
  releaseTimer = null
  if (users > 0) return
  drop()
}

/** 地面のマスクを使い始める。返す関数を 1 回呼ぶと使い終わる */
export function acquireGroundMask(tier: QualityTier): () => void {
  users++
  if (releaseTimer !== null) {
    clearTimeout(releaseTimer)
    releaseTimer = null
  }
  if (!current || current.tier !== tier) {
    drop()
    start(tier)
  }
  let released = false
  return () => {
    if (released) return
    released = true
    users--
    if (users === 0 && releaseTimer === null) releaseTimer = setTimeout(release, 0)
  }
}
