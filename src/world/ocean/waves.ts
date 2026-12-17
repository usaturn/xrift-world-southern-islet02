/**
 * 海の波の表と、シェーダー・CPU で共有する定数（Spec §5.C）。
 *
 * - Gerstner の 10 波（high）/ 上位 6 波（low）。λ ≥ 24 m は WAVE_DIR、λ ≤ 17 m は WIND_DIR を基準の向きにし、表のずれを足す。
 *   Q_i = q/(k_i·A_i·N)、N はそのティアで使う波の数。初期位相 φ_i は stream(SEED, 'ocean/gerstner')。
 * - 位相 (ω_i·abs + φ_i) mod 2π は CPU の倍精度で求めて uGP に入れる（シェーダーで uTime に ω を掛けない）。
 * - 近岸の砕波列・礁嶺の砕波・遡上面の定数（OC）は、GLSL の #define と TS の waterSurface.ts の両方がここを読む。
 */
import { phaseOf } from '../clock'
import { SEED, WAVE_DIR, WIND_DIR } from '../constants'
import type { QualityTier } from '../quality'
import { stream } from '../rng'

export interface GerstnerWave {
  /** 進む向き（単位ベクトル） */
  dx: number
  dz: number
  /** 波数 k = 2π/λ */
  k: number
  /** 振幅（m） */
  A: number
  /** 角振動数 ω = 2π/T */
  omega: number
  /** 初期位相 */
  phi: number
  /** 尖り Q = q/(k·A·N) */
  Q: number
  /** 波長（m） */
  lambda: number
}

/** §5.C の表: [λ, T, A, 向きのずれ（度）, q] */
const TABLE: ReadonlyArray<readonly [number, number, number, number, number]> = [
  [150, 9.8, 0.22, 15, 0.5],
  [95, 7.8, 0.12, 22, 0.5],
  [48, 5.5, 0.16, -8, 0.8],
  [33, 4.6, 0.12, 20, 0.8],
  [24, 3.9, 0.085, -25, 0.8],
  [17, 3.3, 0.06, 35, 0.8],
  [12, 2.8, 0.04, -40, 0.8],
  [8.5, 2.3, 0.028, 10, 0.8],
  [6, 2.0, 0.019, -55, 0.8],
  [4.2, 1.6, 0.013, 50, 0.8],
]

/** ティアごとの波の数 */
export const WAVE_COUNT: Readonly<Record<QualityTier, number>> = { high: 10, low: 6 }

function rotate(v: readonly [number, number], deg: number): [number, number] {
  const a = (deg * Math.PI) / 180
  const c = Math.cos(a)
  const s = Math.sin(a)
  const l = Math.hypot(v[0], v[1])
  return [(v[0] * c - v[1] * s) / l, (v[0] * s + v[1] * c) / l]
}

/** 上位 count 波。φ は 10 波ぶんを同じ順に引くので、high と low で同じ波は同じ位相 */
export function makeGerstnerWaves(count = TABLE.length): GerstnerWave[] {
  const r = stream(SEED, 'ocean/gerstner')
  const phis = TABLE.map(() => r() * 2 * Math.PI)
  const N = count
  return TABLE.slice(0, count).map(([lambda, T, A, off, q], i) => {
    const base = lambda >= 24 ? WAVE_DIR : WIND_DIR
    const [dx, dz] = rotate(base, off)
    const k = (2 * Math.PI) / lambda
    return { dx, dz, k, A, omega: (2 * Math.PI) / T, phi: phis[i], Q: q / (k * A * N), lambda }
  })
}

const cache: Partial<Record<QualityTier, GerstnerWave[]>> = {}

/** ティアの波（モジュールに 1 つ） */
export function wavesFor(tier: QualityTier): readonly GerstnerWave[] {
  return (cache[tier] ??= makeGerstnerWaves(WAVE_COUNT[tier]))
}

/** 海の状態の倍率（uSeaState）。1 = 表の値 */
export const SEA_STATE = 1

/**
 * 近岸の定数（GLSL は OC_* の #define、TS は同じ値）。
 * - H0: 水深 2 m での砕波列の波高 H0·E（Green の法則で浅くなるほど高く、砕波指標 0.78 で頭打ち）
 * - FRONT_S: 砕けた波の前面の立ち上がりの時間（s）。格子の間隔 1.5 個ぶんより短くしない
 * - TROUGH: 谷の高さ（波高に対する割合）。波ごとの振幅に依らず谷が同じ高さなので、波の切り替えで η が跳ばない
 * - SHEET: 砂の上の膜の厚さの上限（m）、LIFT: 膜の持ち上げ（m）
 * - WADE_*: 立ち入りの壁の外 4 m と内側 3 m（高さ H で近似）の砕波列の倍率と山の上限
 * - LIP_*: 礁嶺の唇の時間の山形（s）
 */
export const OC = {
  H0: 0.24,
  FRONT_S: 0.675,
  TROUGH: 0.33,
  SHEET: 0.05,
  LIFT: 0.015,
  WADE_GAIN: 0.6,
  WADE_CAP: 0.12,
  LIP_RISE: 0.6,
  LIP_FALL: 0.8,
} as const

/** シェーダーの uGW・uGP の値を書く（uGW は一度、uGP は毎フレーム） */
export function writeWaveUniforms(
  waves: readonly GerstnerWave[],
  tAbs: number,
  gw: { set(x: number, y: number, z: number, w: number): unknown }[] | null,
  gp: { set(x: number, y: number, z: number, w: number): unknown }[],
): void {
  for (let i = 0; i < waves.length; i++) {
    const w = waves[i]
    if (gw) gw[i].set(w.dx, w.dz, w.k, w.A)
    gp[i].set(phaseOf(w.omega, w.phi, tAbs), w.Q, w.lambda, 0)
  }
}
