/**
 * 島の配置の基本（Spec §3.4）。スポーン、岬、岩・ビーチロックの位置と大きさ、潮だまり、見せ場の位置。
 *
 * - ここは純粋なデータだけを置き、islandField.ts から読まれる（ここから islandField を import しない）。
 * - 岩の中心・回転・大きさ・上面の高さは海岸の場のベイク（heightCoast の岩の足元）が使うので、G は変えない。
 *   上面の高さ（top）は height() から求めた値（中心の地面 + 高さ × (1 − 埋まる割合)）。A2 で汀線の距離の場を替えた後に求め直した。
 * - ビーチロックの中心は pointAtShoreDistance(θ, d)（θ = −0.68〜−0.32、d = −0.5〜1.5）、yawDeg は汀線の接線の向き。
 */

/** スポーン: θ = −1.52 rad、汀線から d = 10 m の点を二分法で解く（islandField.computeSpawn）。yaw 340（−20° と同じ向き） */
export const SPAWN = { theta: -1.52, d: 10, yawDeg: 340 } as const

/** 岩の岬 */
export const OUTCROP = { x: 48, z: 8, r: 9, height: 4.2, sigma: 6.2 } as const

/** 潮だまり（縁から 0.35 m 下げる。水面は G が置く） */
export const TIDE_POOL = { x: 55.5, z: 2.5, r: 1.6, depth: 0.35 } as const

export type RockModel = 'rock_a' | 'rock_b' | 'rock_c'

export interface RockSpec {
  id: string
  model: RockModel
  /** 中心（m） */
  x: number
  z: number
  /** 回転（度、+Y まわり） */
  yawDeg: number
  /** 置いたときの外形の大きさ（幅 x・高さ y・奥行き z、m）。G は GLB をこの大きさへ軸ごとに拡大する */
  size: readonly [number, number, number]
  /** 地面に埋まる割合（0.2〜0.5） */
  bury: number
  /** 上面の高さ（世界の y、m） */
  top: number
  /** low ティアでも置く */
  low: boolean
}

/** 岬の岩（high 9 / low 6） */
export const ROCKS: readonly RockSpec[] = [
  { id: 'R1', model: 'rock_c', x: 47.0, z: 5.5, yawDeg: 20, size: [4.6, 1.9, 2.4], bury: 0.3, top: 5.67, low: true },
  { id: 'R2', model: 'rock_a', x: 51.5, z: 9.5, yawDeg: 75, size: [2.6, 1.6, 2.0], bury: 0.35, top: 4.38, low: true },
  { id: 'R3', model: 'rock_b', x: 44.0, z: 10.5, yawDeg: 140, size: [1.8, 1.0, 1.5], bury: 0.4, top: 3.68, low: false },
  { id: 'R4', model: 'rock_a', x: 53.5, z: 4.0, yawDeg: 210, size: [2.2, 1.4, 1.7], bury: 0.3, top: 2.46, low: true },
  { id: 'R5', model: 'rock_c', x: 49.5, z: 13.0, yawDeg: 300, size: [3.8, 1.5, 2.0], bury: 0.35, top: 3.25, low: true },
  { id: 'R6', model: 'rock_b', x: 55.0, z: 7.5, yawDeg: 35, size: [1.6, 0.9, 1.3], bury: 0.3, top: 1.86, low: false },
  { id: 'R7', model: 'rock_a', x: 42.5, z: 6.0, yawDeg: 255, size: [2.0, 1.1, 1.6], bury: 0.4, top: 3.82, low: true },
  { id: 'R8', model: 'rock_b', x: 57.0, z: 1.0, yawDeg: 160, size: [1.4, 0.8, 1.1], bury: 0.3, top: 0.77, low: false },
  { id: 'R9', model: 'rock_c', x: 52.5, z: 15.5, yawDeg: 95, size: [3.2, 1.2, 1.8], bury: 0.4, top: 1.02, low: true },
]

export interface BeachRockSpec {
  id: string
  /** 中心（m）。東南東の潮間帯 θ ∈ [−0.7, −0.3]、d ∈ [−1, 2] */
  x: number
  z: number
  /** 板の長さ（汀線に沿う向き）と幅（m）、厚さ（m） */
  length: number
  width: number
  thickness: number
  /** 長さの向き（度、+Y まわり） */
  yawDeg: number
  /** 海側へ傾く角度（度） */
  tiltDeg: number
  low: boolean
}

/** ビーチロック（high 5 / low 3） */
export const BEACH_ROCKS: readonly BeachRockSpec[] = [
  { id: 'BR1', x: 33.32, z: -26.95, length: 3.2, width: 1.6, thickness: 0.25, yawDeg: -15, tiltDeg: 8, low: true },
  { id: 'BR2', x: 38.5, z: -26.34, length: 2.4, width: 1.3, thickness: 0.22, yawDeg: -21, tiltDeg: 7, low: false },
  { id: 'BR3', x: 42.15, z: -23.03, length: 3.6, width: 1.8, thickness: 0.28, yawDeg: -28, tiltDeg: 9, low: true },
  { id: 'BR4', x: 48.3, z: -20.42, length: 2.0, width: 1.1, thickness: 0.2, yawDeg: -37, tiltDeg: 6, low: false },
  { id: 'BR5', x: 50.33, z: -16.68, length: 2.8, width: 1.5, thickness: 0.24, yawDeg: -47, tiltDeg: 10, low: true },
]

/** 見せ場の位置（§3.4 の配置の表）。G・F は自分の layout からこれを参照してよい */
export const SHOWCASE = {
  driftwood: { x: -9.5, z: -23.5, angleToShoreDeg: 15 },
  letterBottle: { x: -6.8, z: -25.6 },
  glassFloat: { x: -10.4, z: -25.2 },
  floatingBottle: { x: 8, z: -38 },
  hermitCoconut: { x: -7.5, z: -13.5 },
  crabs: [
    [0.4, -24.6],
    [-1.2, -25.2],
    [2.4, -24.2],
  ] as ReadonlyArray<readonly [number, number]>,
  heron: { x: 6, z: -31 },
  frigateCenter: { x: 0, z: 0 },
  ternReef: { x: 0, y: 12, z: -110 },
} as const

/** スポーンから浜への通路（低木・背景のヤシを置かない x の範囲） */
export const SPAWN_CORRIDOR_X: readonly [number, number] = [-4, 6]
