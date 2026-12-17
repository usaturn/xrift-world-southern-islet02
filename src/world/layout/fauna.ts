/**
 * カニとクロサギの配置（Spec §3.4・§5.F）。F が持つ。placeFauna は純粋関数（同じ場・ティアで同じ結果。three を使わない）。
 *
 * - スナガニ: 見せ場の 3 匹（V06）と、d ∈ [6, 12]、x ∈ [−30, 40] のポアソン円板の巣穴の近くに残り。各個体は自分の巣穴を持つ。
 *   巣穴は high 18 / low 10。見せ場の 3 つ（V06 の手前）のほかは d ∈ [6, 12]。スポーンの点から 2 m 以内には掘らない。
 * - オカヤドカリ: 割れたヤシの実（G、(−7.5, −13.5)）の周りに 4〜6 匹（実を向いて食べる）、残りは植生の縁を歩く。
 * - イワガニ: 岬の H ∈ [0.1, 3]、岩の足元を避けた跳び移りの点。
 * - クロサギ: 主浜の水際と浅瀬 x ∈ [−30, 30]。初期位置は V02u・V02d に写る水際（(−3.4, −31.1)）。
 * - 痕跡: スナガニの足跡（巣穴から海へ）、ヤドカリの引きずり跡（植生の縁 d ≈ 14 から漂着物の帯へ曲がって下る）、
 *   鳥の 3 本指の足跡（d 1〜5）、風で丸くなった古い人の足跡（28 cm）、巣穴の砂の粒。swBaseline > 0.3 の所には置かない。
 */
import { SEED, SWASH } from '../constants'
import type { IslandField } from '../islandField'
import type { QualityTier } from '../quality'
import { stream, randRange, type Rng } from '../rng'
import { baselineWet } from '../swash'
import { OUTCROP, ROCKS, SHOWCASE, SPAWN_CORRIDOR_X } from './core'
import { palmRoots } from './palms'

/** スナガニの範囲: 主浜と東の浜の d ∈ [3, 12]、x ∈ [−30, 40] */
export const GHOST_CRAB_RANGE = { dMin: 3, dMax: 12, xMin: -30, xMax: 40 } as const

/** 見せるためのスナガニ（初期状態で V06 に写る） */
export const SHOWCASE_CRABS: ReadonlyArray<readonly [number, number]> = SHOWCASE.crabs

/** オカヤドカリの群れの中心（割れたヤシの実） */
export const HERMIT_CENTER: readonly [number, number] = [SHOWCASE.hermitCoconut.x, SHOWCASE.hermitCoconut.z]

/**
 * クロサギ: 主浜の遡上帯の下の方 x ∈ [−30, 30]。初期位置（好みの場所。飛んで降りた所へ移る）は V02u・V02d の画面に写る水際
 * （立つ所は heronSim が水深で決める）。
 * 飛び立つ距離は 15.5 m、警戒は 20 m（Spec の 6 m から変えた。V12 の脅威の点 (−10, −38) は水際から 8 m 沖で、
 * V02u に写る水際の鳥まで 11〜15 m ある。サギ類の飛び立つ距離は 10〜30 m と長い）。
 */
export const HERON = { init: [-0.6, -29.3] as const, xMin: -30, xMax: 30, flushR: 15.5, alertR: 20 } as const

/** 見せ場の巣穴（V06 の 3 匹のもの） */
export const BURROWS: ReadonlyArray<readonly [number, number]> = [
  [0.9, -24.1],
  [-1.6, -24.7],
  [2.1, -23.6],
]

/**
 * 見せ場の時刻。V06: 見せ場の 3 匹が画面に入り、2 匹が歩いている時刻（t と t + 1.5 で脚の運びと位置が変わる）。
 * V12: クロサギは V12 の画面（沖向き）には入らない（V02u・V02d に写る）。脅威 (−10, −38) で飛び立つ。
 */
export const SHOWCASE_T_V06: number = 1004
export const SHOWCASE_T_V12: number = 1000

export const FAUNA_COUNTS = {
  ghost: { high: 12, low: 6 },
  hermit: { high: 8, low: 4 },
  rock: { high: 4, low: 2 },
  burrow: { high: 18, low: 10 },
  traces: { high: 220, low: 80 },
} as const

export interface BurrowPlacement {
  x: number
  z: number
  /** 穴の半径（m） */
  r: number
  /** 掘り出した砂の三日月が向く方位（rad、+X から +Z へ。海の向きに寄せる） */
  dir: number
  /** 住んでいるスナガニの番号（−1 = 空き） */
  owner: number
}

export interface GhostPlacement {
  x: number
  z: number
  /** 体の向き（rad、+Y まわり。局所の +Z（目の側）が (sin yaw, cos yaw) を向く） */
  yaw: number
  /** 甲の幅（m） */
  width: number
  burrow: number
  showcase: boolean
  /** はさみの大きい側（1 = 右、−1 = 左） */
  major: 1 | -1
}

export interface HermitPlacement {
  x: number
  z: number
  yaw: number
  /** 殻の高さ（m） */
  shellH: number
  /** 0 = サザエ、1 = アマオブネ、2 = タマガイ */
  shell: 0 | 1 | 2
  /** 0 = 橙赤、1 = 紫 */
  legHue: 0 | 1
  /** ヤシの実で食べている */
  feeding: boolean
}

export interface RockCrabPlacement {
  /** 跳び移る点（x, z）。最初の点に置く */
  points: Array<[number, number]>
  width: number
}

export type TraceKind = 'ghostTrack' | 'hermitTrail' | 'birdPrint' | 'footprint' | 'burrow'

/** 道（幅を持つ折れ線）の痕跡 */
export interface TracePath {
  kind: 'ghostTrack' | 'hermitTrail'
  /** 点（x, z）。間隔 2〜5 cm に細かくしてから使う */
  points: Array<[number, number]>
  width: number
  /** 濃さ 0..1（古いものは薄い） */
  strength: number
}

/** 1 つずつ置く痕跡 */
export interface TraceStamp {
  kind: 'birdPrint' | 'footprint' | 'burrow'
  x: number
  z: number
  /** 向き（rad）。局所の +X（足跡の進む向き・掘り出した砂の向き）が世界の (cos yaw, sin yaw)（x, z） */
  yaw: number
  /** 大きさ（m、局所の +X の長さ） */
  size: number
  /** 左右（−1 で鏡像） */
  flip: 1 | -1
  strength: number
  variant: number
}

export interface FaunaPlan {
  ghosts: GhostPlacement[]
  burrows: BurrowPlacement[]
  hermits: HermitPlacement[]
  rockCrabs: RockCrabPlacement[]
  heron: { x: number; z: number; yaw: number }
  paths: TracePath[]
  stamps: TraceStamp[]
}

const SPAWN_XZ: readonly [number, number] = [1.005, -19.776]

/** その点の長い記憶の濡れ（0..1）。swBaseline */
export function swBaselineAt(field: IslandField, x: number, z: number): number {
  const s = field.coastAt(x, z, { H: 0, sdf: 0, Ta: 0, Tas: 0, E: 0, seagrass: 0, rubble: 0, crestDepth: 0 })
  const E = Math.max(0.05, s.E)
  const hN = (s.H - SWASH.RMIN * E) / ((SWASH.RMAX - SWASH.RMIN) * E)
  return baselineWet(hN)
}

/** 下り（海）の向きの単位ベクトル（x, z）。メッシュの法線の水平成分 */
function downhill(field: IslandField, x: number, z: number): [number, number] {
  const e = 0.25
  const gx = field.meshHeightAt(x + e, z) - field.meshHeightAt(x - e, z)
  const gz = field.meshHeightAt(x, z + e) - field.meshHeightAt(x, z - e)
  const l = Math.hypot(gx, gz)
  if (l < 1e-6) return [0, -1]
  return [-gx / l, -gz / l]
}

function nearPalm(x: number, z: number, margin: number): boolean {
  for (const p of palmRoots()) if (Math.hypot(x - p.x, z - p.z) < p.r + margin) return true
  return false
}

/** 岩の足元（回転した箱 + 余白）の中か */
function inRock(x: number, z: number, margin: number): boolean {
  for (const r of ROCKS) {
    const a = (-r.yawDeg * Math.PI) / 180
    const dx = x - r.x
    const dz = z - r.z
    const lx = dx * Math.cos(a) - dz * Math.sin(a)
    const lz = dx * Math.sin(a) + dz * Math.cos(a)
    if (Math.abs(lx) < r.size[0] / 2 + margin && Math.abs(lz) < r.size[2] / 2 + margin) return true
  }
  return false
}

/** 最良候補法のポアソン円板 */
function poisson(
  r: Rng,
  n: number,
  minDist: number,
  existing: ReadonlyArray<readonly [number, number]>,
  sample: () => [number, number] | null,
  tries = 24,
): Array<[number, number]> {
  const out: Array<[number, number]> = []
  const all: Array<readonly [number, number]> = [...existing]
  for (let i = 0; i < n; i++) {
    let best: [number, number] | null = null
    let bestD = -1
    for (let t = 0; t < tries; t++) {
      const c = sample()
      if (!c) continue
      let d = Infinity
      for (const p of all) d = Math.min(d, Math.hypot(c[0] - p[0], c[1] - p[1]))
      if (d > bestD) {
        bestD = d
        best = c
      }
    }
    if (!best || bestD < minDist) continue
    out.push(best)
    all.push(best)
  }
  void r
  return out
}

/** 汀線に沿う向き（+X 寄りを選ぶ） */
function alongShore(dn: readonly [number, number]): [number, number] {
  const t: [number, number] = [-dn[1], dn[0]]
  return t[0] >= 0 ? t : [-t[0], -t[1]]
}

export function placeFauna(field: IslandField, tier: QualityTier): FaunaPlan {
  const nGhost = FAUNA_COUNTS.ghost[tier]
  const nHermit = FAUNA_COUNTS.hermit[tier]
  const nRock = FAUNA_COUNTS.rock[tier]
  const nBurrow = FAUNA_COUNTS.burrow[tier]

  // ---- 巣穴
  const rb = stream(SEED, 'crabs/burrows')
  const burrows: BurrowPlacement[] = []
  const burrowDir = (x: number, z: number, rr: Rng) => {
    const dn = downhill(field, x, z)
    return Math.atan2(dn[1], dn[0]) + randRange(rr, -0.6, 0.6)
  }
  for (const [x, z] of BURROWS) burrows.push({ x, z, r: randRange(rb, 0.02, 0.025), dir: burrowDir(x, z, rb), owner: -1 })
  const okBurrow = (x: number, z: number): boolean => {
    const d = field.shoreParam(x, z)
    if (d < 6 || d > 12) return false
    if (Math.hypot(x - SPAWN_XZ[0], z - SPAWN_XZ[1]) < 2) return false
    if (nearPalm(x, z, 0.6)) return false
    if (swBaselineAt(field, x, z) > 0.3) return false
    return true
  }
  const extra = poisson(rb, nBurrow - burrows.length, 1.1, BURROWS, () => {
    const x = randRange(rb, GHOST_CRAB_RANGE.xMin, GHOST_CRAB_RANGE.xMax)
    const z = randRange(rb, -40, -8)
    return okBurrow(x, z) ? [x, z] : null
  })
  for (const [x, z] of extra) burrows.push({ x, z, r: randRange(rb, 0.02, 0.025), dir: burrowDir(x, z, rb), owner: -1 })

  // ---- スナガニ
  const rg = stream(SEED, 'crabs/ghosts')
  const ghosts: GhostPlacement[] = []
  for (let i = 0; i < Math.min(3, nGhost); i++) {
    const [x, z] = SHOWCASE_CRABS[i]
    const dn = downhill(field, x, z)
    // 見せ場の 3 匹は横向き（汀線に沿う向きを体の左右に）。少しずつ向きを変える
    const yaw = Math.atan2(-dn[0], -dn[1]) + [0.35, -0.5, 1.1][i]
    ghosts.push({ x, z, yaw, width: [0.046, 0.042, 0.049][i], burrow: i, showcase: true, major: i === 1 ? -1 : 1 })
    burrows[i].owner = i
  }
  for (let i = ghosts.length; i < nGhost; i++) {
    const b = burrows[i]
    if (!b) break
    // 巣穴から海の側へ 0.3〜1.2 m
    const dn = downhill(field, b.x, b.z)
    const t = alongShore(dn)
    const k = randRange(rg, 0.3, 1.2)
    const s = randRange(rg, -0.8, 0.8)
    const x = b.x + dn[0] * k + t[0] * s
    const z = b.z + dn[1] * k + t[1] * s
    ghosts.push({
      x,
      z,
      yaw: randRange(rg, -Math.PI, Math.PI),
      width: randRange(rg, 0.038, 0.05),
      burrow: i,
      showcase: false,
      major: rg() < 0.5 ? 1 : -1,
    })
    b.owner = i
  }

  // ---- オカヤドカリ（実の周りに 4〜6 匹）
  const rh = stream(SEED, 'crabs/hermits')
  const hermits: HermitPlacement[] = []
  const nFeed = Math.min(nHermit, tier === 'high' ? 6 : 4)
  const [hx, hz] = HERMIT_CENTER
  for (let i = 0; i < nHermit; i++) {
    const feeding = i < nFeed
    let x: number
    let z: number
    let yaw: number
    if (feeding) {
      const a = (i / nFeed) * Math.PI * 2 + randRange(rh, -0.3, 0.3)
      const rr = randRange(rh, 0.2, 0.34)
      x = hx + Math.cos(a) * rr
      z = hz + Math.sin(a) * rr
      // 実を向く（局所の前 +Z を中心へ）
      yaw = Math.atan2(hx - x, hz - z) + randRange(rh, -0.35, 0.35)
    } else {
      const a = randRange(rh, 0, Math.PI * 2)
      const rr = randRange(rh, 1.5, 4)
      x = hx + Math.cos(a) * rr
      z = hz + Math.sin(a) * rr
      yaw = randRange(rh, -Math.PI, Math.PI)
    }
    hermits.push({
      x,
      z,
      yaw,
      shellH: randRange(rh, 0.024, 0.048),
      shell: (i % 3) as 0 | 1 | 2,
      legHue: rh() < 0.6 ? 0 : 1,
      feeding,
    })
  }

  // ---- イワガニ（岬の H ∈ [0.1, 3]、岩の足元を避ける）
  const rr = stream(SEED, 'crabs/rock')
  const rockCrabs: RockCrabPlacement[] = []
  const okRock = (x: number, z: number) => {
    const h = field.meshHeightAt(x, z)
    return h >= 0.1 && h <= 3 && !inRock(x, z, 0.12)
  }
  const centers: Array<[number, number]> = []
  for (let i = 0; i < nRock && centers.length < nRock; i++) {
    for (let t = 0; t < 400; t++) {
      const a = randRange(rr, 0, Math.PI * 2)
      const d = randRange(rr, 4, OUTCROP.r + 4)
      const x = OUTCROP.x + Math.cos(a) * d
      const z = OUTCROP.z + Math.sin(a) * d
      if (!okRock(x, z)) continue
      if (centers.some((c) => Math.hypot(c[0] - x, c[1] - z) < 2.5)) continue
      centers.push([x, z])
      break
    }
  }
  for (const [cx, cz] of centers) {
    const pts: Array<[number, number]> = [[cx, cz]]
    for (let t = 0; t < 200 && pts.length < 6; t++) {
      const [px, pz] = pts[pts.length - 1]
      const a = randRange(rr, 0, Math.PI * 2)
      const d = randRange(rr, 0.2, 0.5)
      const x = px + Math.cos(a) * d
      const z = pz + Math.sin(a) * d
      if (!okRock(x, z) || Math.hypot(x - cx, z - cz) > 1.4) continue
      pts.push([x, z])
    }
    rockCrabs.push({ points: pts, width: randRange(rr, 0.05, 0.075) })
  }

  // ---- クロサギ
  const heron = { x: HERON.init[0], z: HERON.init[1], yaw: 0.35 }

  // ---- 痕跡
  const rt = stream(SEED, 'crabs/traces')
  const paths: TracePath[] = []
  const stamps: TraceStamp[] = []
  const budget = FAUNA_COUNTS.traces[tier]
  let used = 0
  const dry = (x: number, z: number) => swBaselineAt(field, x, z) <= 0.3

  // 巣穴: 穴と掘り出した砂（1 枚）
  for (const b of burrows) {
    // 住んでいる巣穴は湿った新しい砂の粒、空き家は乾いて崩れた古いもの
    stamps.push({ kind: 'burrow', x: b.x, z: b.z, yaw: b.dir, size: b.r * 13, flip: 1, strength: 1, variant: b.owner >= 0 ? 0 : 1 })
    used++
  }

  // スナガニの足跡: 巣穴から海へ（曲がりながら 1〜3 m）
  const trackFrom = tier === 'high' ? burrows.length : Math.ceil(burrows.length * 0.6)
  for (let i = 0; i < trackFrom; i++) {
    const b = burrows[i]
    const nTr = i < 3 ? 2 : rt() < 0.6 ? 1 : 2
    for (let j = 0; j < nTr; j++) {
      const pts: Array<[number, number]> = []
      let x = b.x
      let z = b.z
      const dn = downhill(field, x, z)
      let a = Math.atan2(dn[1], dn[0]) + randRange(rt, -0.9, 0.9)
      const len = randRange(rt, 1.0, 3.2)
      const steps = Math.ceil(len / 0.08)
      // 巣穴の縁から始める
      x += Math.cos(a) * b.r * 2.2
      z += Math.sin(a) * b.r * 2.2
      for (let s = 0; s <= steps; s++) {
        if (!dry(x, z)) break
        pts.push([x, z])
        a += randRange(rt, -0.18, 0.18)
        x += Math.cos(a) * 0.08
        z += Math.sin(a) * 0.08
      }
      if (pts.length >= 4) {
        paths.push({ kind: 'ghostTrack', points: pts, width: 0.05, strength: randRange(rt, 0.55, 1) })
        used += Math.ceil(pts.length / 5)
      }
    }
  }

  // ヤドカリの引きずり跡: 植生の縁（d ≈ 14）から漂着物の帯（H ≈ wrackH）へ曲がって下る
  const nTrail = tier === 'high' ? 6 : 3
  for (let i = 0; i < nTrail; i++) {
    // 群れの近くから始める（東西 ±14 m）
    let x = hx + randRange(rt, -12, 12)
    let z = hz + randRange(rt, -3, 1)
    for (let t = 0; t < 40 && Math.abs(field.shoreParam(x, z) - 14) > 1.5; t++) {
      const dn = downhill(field, x, z)
      const d = field.shoreParam(x, z)
      x += dn[0] * (d - 14) * 0.5
      z += dn[1] * (d - 14) * 0.5
    }
    if (SPAWN_CORRIDOR_X[0] - 1 < x && x < SPAWN_CORRIDOR_X[1] + 1) x += x < 1 ? -6 : 6
    const pts: Array<[number, number]> = []
    const dn0 = downhill(field, x, z)
    let a = Math.atan2(dn0[1], dn0[0]) + randRange(rt, -0.7, 0.7)
    const wiggle = randRange(rt, 0.6, 1.6)
    const ph = randRange(rt, 0, 6.28)
    for (let s = 0; s < 400; s++) {
      if (nearPalm(x, z, 0.2)) break
      pts.push([x, z])
      const dn = downhill(field, x, z)
      const ad = Math.atan2(dn[1], dn[0])
      // 下りへ緩く寄せ、ゆっくり蛇行する
      let da = ad - a
      while (da > Math.PI) da -= 2 * Math.PI
      while (da < -Math.PI) da += 2 * Math.PI
      a += 0.04 * da + 0.05 * Math.sin(s * 0.06 * wiggle + ph) + randRange(rt, -0.05, 0.05)
      x += Math.cos(a) * 0.05
      z += Math.sin(a) * 0.05
      if (field.meshHeightAt(x, z) < field.wrackH(x, z) + 0.02 || !dry(x, z)) break
    }
    if (pts.length >= 10) {
      paths.push({ kind: 'hermitTrail', points: pts, width: randRange(rt, 0.034, 0.05), strength: randRange(rt, 0.6, 1) })
      used += Math.ceil(pts.length / 8)
    }
  }

  // 古い人の足跡（風で丸くなった 28 cm）: 西の浜を斜めに横切る 1 本
  {
    let x = -22
    let z = -21
    const pts: Array<[number, number]> = []
    let a = Math.atan2(-0.42, 1)
    for (let s = 0; s < 22; s++) {
      if (!dry(x, z) || field.shoreParam(x, z) < 2) break
      pts.push([x, z])
      a += randRange(rt, -0.06, 0.06)
      x += Math.cos(a) * 0.68
      z += Math.sin(a) * 0.68
    }
    for (let s = 0; s < pts.length; s++) {
      const [px, pz] = pts[s]
      const side: 1 | -1 = s % 2 === 0 ? 1 : -1
      const nx = -Math.sin(a)
      const nz = Math.cos(a)
      stamps.push({
        kind: 'footprint',
        x: px + nx * 0.09 * side,
        z: pz + nz * 0.09 * side,
        yaw: a + randRange(rt, -0.12, 0.12) + side * 0.08,
        size: 0.28,
        flip: side,
        strength: randRange(rt, 0.45, 0.75),
        variant: s % 2,
      })
      used++
    }
  }

  // 鳥の 3 本指の足跡（d 1〜5、乾いた所）: 歩いた列を 3〜6 本
  const remaining = Math.max(0, budget - used)
  const nWalk = tier === 'high' ? 6 : 2
  let left = remaining
  for (let w = 0; w < nWalk && left > 0; w++) {
    let x = 0
    let z = 0
    let found = false
    for (let t = 0; t < 200; t++) {
      x = randRange(rt, -28, 38)
      z = randRange(rt, -36, -18)
      const d = field.shoreParam(x, z)
      if (d >= 1 && d <= 5 && dry(x, z) && !(SPAWN_CORRIDOR_X[0] < x && x < SPAWN_CORRIDOR_X[1])) {
        found = true
        break
      }
    }
    if (!found) continue
    const t0 = alongShore(downhill(field, x, z))
    let a = Math.atan2(t0[1], t0[0]) + (rt() < 0.5 ? Math.PI : 0) + randRange(rt, -0.5, 0.5)
    const n = Math.min(left, Math.floor(randRange(rt, 8, 18)))
    for (let s = 0; s < n; s++) {
      const d = field.shoreParam(x, z)
      if (d < 0.8 || d > 5.5 || !dry(x, z)) break
      const side = s % 2 === 0 ? 1 : -1
      stamps.push({
        kind: 'birdPrint',
        x: x - Math.sin(a) * 0.025 * side,
        z: z + Math.cos(a) * 0.025 * side,
        yaw: a + side * 0.12 + randRange(rt, -0.1, 0.1),
        size: 0.04 * randRange(rt, 0.9, 1.15),
        flip: side as 1 | -1,
        strength: randRange(rt, 0.6, 1),
        variant: rt() < 0.5 ? 0 : 1,
      })
      left--
      a += randRange(rt, -0.25, 0.25)
      const stepL = randRange(rt, 0.055, 0.075)
      x += Math.cos(a) * stepL
      z += Math.sin(a) * stepL
    }
  }

  return { ghosts, burrows, hermits, rockCrabs, heron, paths, stamps }
}
