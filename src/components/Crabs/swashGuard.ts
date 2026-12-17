/**
 * カニを遡上の水に入れない見張り（Spec §5.F）。swash.ts と同じ遡上の式（倍精度）で、先の数波を読む。
 *
 * - safeH: 今の波と次の 3 波（約 25 s）の最高の水位 + 余白。カニはこれより上にいる（帯の下限）。
 * - safeHFar: 次の 6 波（約 45 s）まで。歩き回る先はこれより上を選ぶ。
 * - tCover: その点が水に覆われるまでの秒数（3 波先まで。無ければ Infinity）。
 * - 段波が着いた直後は水際が 7 m/s ほどで駆け上がるので、水際を見てから逃げるのでは間に合わない。
 *   覆われる時刻を先に求め、そこまでに safeH の上へ着くように逃げ始める。
 */
import { SWASH } from '../../world/constants'
import type { CoastSample, IslandField } from '../../world/islandField'
import { boreAmplitude, boreIndex, SW_TABLE } from '../../world/swash'

const N = SWASH.TABLE
const CYC = SWASH.CYCLE
const PU = SWASH.PU

export interface SwashInfo {
  /** 地面の高さ（海岸のベイクの H） */
  H: number
  safeH: number
  safeHFar: number
  tCover: number
  covered: boolean
  /** 今の水位 R */
  R: number
  /** 今の波が引いている（u > PU）、次の波の始まりまでの秒数 */
  falling: boolean
  tNext: number
  /** 斜面の勾配 |∇H|（水平 1 m あたり） */
  E: number
}

function mod(a: number, m: number): number {
  const r = a % m
  return r < 0 ? r + m : r
}

function boreStart(k: number): number {
  const i = k & (N - 1)
  return SW_TABLE.S[i] + ((k - i) / N) * CYC
}

function shape(u: number): number {
  if (u <= 0 || u >= 1) return 0
  const a = u < PU ? 1 - u / PU : (u - PU) / (1 - PU)
  return 1 - a * a
}

const tmpS: CoastSample = { H: 0, sdf: 0, Ta: 0, Tas: 0, E: 0, seagrass: 0, rubble: 0, crestDepth: 0 }

export const SAFE_MARGIN = 0.03

export function swashInfo(field: IslandField, x: number, z: number, tAbs: number, out: SwashInfo): SwashInfo {
  const s = field.coastAt(x, z, tmpS)
  const E = Math.max(0.05, s.E)
  const rmin = SWASH.RMIN * E
  const H = s.H
  const c = mod(mod(tAbs, CYC) - s.Tas, CYC)
  const k = boreIndex(c)
  let safe = rmin
  let safeFar = rmin
  let tCover = Infinity
  let covered = false
  let R = rmin
  for (let j = k - 1; j <= k + 6; j++) {
    const bs = boreStart(j)
    const bd = SW_TABLE.D[j & (N - 1)]
    if (c > bs + bd) continue
    const A = boreAmplitude(j, E, x, z)
    const peak = rmin + A
    if (j <= k + 3) safe = Math.max(safe, peak)
    safeFar = Math.max(safeFar, peak)
    const u = (c - bs) / bd
    if (u > 0 && u < 1) R = Math.max(R, rmin + A * shape(u))
    if (j > k + 3) continue
    const q = (H - rmin) / A
    if (!(q < 1)) continue
    const sq = Math.sqrt(1 - q)
    const tIn = bs + bd * PU * (1 - sq)
    const tOut = bs + bd * (PU + (1 - PU) * sq)
    if (c >= tIn && c <= tOut) covered = true
    else if (tIn > c) tCover = Math.min(tCover, tIn - c)
  }
  const uk = (c - boreStart(k)) / SW_TABLE.D[k & (N - 1)]
  out.H = H
  out.safeH = safe + SAFE_MARGIN
  out.safeHFar = safeFar + SAFE_MARGIN
  out.tCover = covered ? 0 : tCover
  out.covered = covered
  out.R = R
  out.falling = uk > PU
  out.tNext = boreStart(k + 1) - c
  out.E = E
  return out
}

export function makeSwashInfo(): SwashInfo {
  return { H: 0, safeH: 0, safeHFar: 0, tCover: Infinity, covered: false, R: 0, falling: false, tNext: 0, E: 1 }
}
