/**
 * 遡上モデル（Spec §4.4）。`glsl/swash.glsl.ts` と同じ式を倍精度で計算する。
 * カニ・音・視点の時刻はこれを使う。
 *
 * - 64 波の表（SW_TABLE）を 1 周 480 s で回す。波 j の周期は 7.5·(1 + 0.44·(r − 0.5)) を和が 480 s になるよう正規化。
 * - 4 波に 1 波は長さが 1.3 倍で、前の波の引き波に次の波が重なる。
 * - R = RMIN·E + max(A_k·f(u_k), A_{k−1}·f(u_{k−1}))。時間にも場所にも連続。
 */
import { SEED, SWASH } from './constants'
import type { IslandField, CoastSample } from './islandField'
import { vnoise2 } from './noise'
import { stream } from './rng'

const N = SWASH.TABLE
const CYC = SWASH.CYCLE
const PU = SWASH.PU
const RMIN = SWASH.RMIN
const RMAX = SWASH.RMAX

export interface RunupState {
  /** 遡上の水位（静水面からの高さ、m） */
  R: number
  /** 今の波の位相 0..1（1 を超えると終わった波） */
  u: number
  /** 今の波の表の番号 0..63 */
  k: number
  /** 今の波の振幅 A_k（m） */
  A: number
  /** 寄せる波と引き波がぶつかっている */
  colliding: boolean
}

function buildTable(): { S: Float64Array; D: Float32Array; amp: Float32Array; seed: Float32Array } {
  const r = stream(SEED, 'swash/table')
  const T = new Float64Array(N)
  let sum = 0
  for (let j = 0; j < N; j++) {
    T[j] = SWASH.T_MEAN * (1 + SWASH.T_SPREAD * (r() - 0.5))
    sum += T[j]
  }
  const norm = CYC / sum
  for (let j = 0; j < N; j++) T[j] *= norm
  // 4 波ごとの組の中で 1 波だけ、長さを延ばして次の波と重ねる（組の中の位置は乱数）
  const over = new Uint8Array(N)
  const every = SWASH.OVERLAP_EVERY
  for (let g = 0; g < N; g += every) over[g + Math.min(every - 1, Math.floor(r() * every))] = 1
  const S = new Float64Array(N)
  const D = new Float32Array(N)
  const amp = new Float32Array(N)
  const seed = new Float32Array(N)
  let acc = 0
  for (let k = 0; k < N; k++) {
    S[k] = acc
    acc += T[k]
    D[k] = T[k] * (1 + (over[k] ? SWASH.OVERLAP : 0))
    const group = 0.5 + 0.5 * Math.cos((2 * Math.PI * S[k]) / SWASH.GROUP_T)
    amp[k] = (0.45 + 0.55 * group) * (0.8 + 0.2 * r())
    seed[k] = r()
  }
  return { S, D, amp, seed }
}

/** 64 波の表。SEED から作り、uSwTab に (S, D, amp, seed) で詰める */
export const SW_TABLE: { S: Float64Array; D: Float32Array; amp: Float32Array; seed: Float32Array } = buildTable()

const S_TAB = SW_TABLE.S
const D_TAB = SW_TABLE.D
const AMP = SW_TABLE.amp
const SEEDS = SW_TABLE.seed

function mod(a: number, m: number): number {
  const r = a % m
  return r < 0 ? r + m : r
}

/** 波 k の開始時刻（周期の中。k は負でも 64 以上でもよい） */
function boreS(k: number): number {
  const i = k & (N - 1)
  return S_TAB[i] + ((k - i) / N) * CYC
}

/** S_k ≤ c < S_{k+1} の k（c は 0〜480 に折り返した位相）。GLSL の swFind と同じ 6 段の二分探索 */
export function boreIndex(c: number): number {
  let lo = 0
  let hi = N - 1
  for (let s = 0; s < 6; s++) {
    const m = (lo + hi + 1) >> 1
    if (S_TAB[m] <= c) lo = m
    else hi = m - 1
  }
  return lo
}

function shape(u: number): number {
  if (u <= 0 || u >= 1) return 0
  const a = u < PU ? 1 - u / PU : (u - PU) / (1 - PU)
  return 1 - a * a
}

function lobe(x: number, z: number, k: number): number {
  const s = SEEDS[k & (N - 1)]
  return vnoise2(x / SWASH.LOBE_SCALE + s * 17.31, z / SWASH.LOBE_SCALE + s * 31.73) * 2 - 1
}

/** 波 k のその場所での振幅 A_k（m） */
export function boreAmplitude(k: number, E: number, x: number, z: number): number {
  return (RMAX - RMIN) * E * AMP[k & (N - 1)] * (1 + SWASH.LOBE_AMP * lobe(x, z, k))
}

/**
 * 遡上の水位。tSw は uSwTime と同じ（abs mod 480。abs をそのまま渡してもよい）、Tas は最寄りの汀線の到達時刻。
 */
export function runup(tSw: number, Tas: number, E: number, x: number, z: number, out?: RunupState): RunupState {
  const o = out ?? { R: 0, u: 0, k: 0, A: 0, colliding: false }
  const c = mod(tSw - Tas, CYC)
  const k = boreIndex(c)
  const s0 = boreS(k)
  const d0 = D_TAB[k]
  const s1 = boreS(k - 1)
  const d1 = D_TAB[(k - 1) & (N - 1)]
  const u0 = (c - s0) / d0
  const u1 = (c - s1) / d1
  const a0 = boreAmplitude(k, E, x, z)
  const a1 = boreAmplitude(k - 1, E, x, z)
  o.R = RMIN * E + Math.max(a0 * shape(u0), a1 * shape(u1))
  o.u = u0
  o.k = k
  o.A = a0
  o.colliding = c - s0 < 0.2 * d0 && u1 > PU && u1 < 1
  return o
}

/**
 * 高さ H の点が最後に水から出てからの秒数。0 = 水の下、1e4 = lookback 波のあいだ一度も覆われていない。
 * GLSL の swDry と同じ。
 */
export function timeSinceUncovered(
  tSw: number,
  Tas: number,
  E: number,
  x: number,
  z: number,
  H: number,
  lookback: number = SWASH.LOOKBACK.high,
): number {
  const c = mod(tSw - Tas, CYC)
  const rmin = RMIN * E
  if (H <= rmin) return 0
  const k = boreIndex(c)
  let lastOut = -1e9
  for (let j = 0; j < lookback; j++) {
    const kk = k - j
    const q = (H - rmin) / boreAmplitude(kk, E, x, z)
    if (!(q < 1)) continue
    const s = Math.sqrt(1 - q)
    const bs = boreS(kk)
    const bd = D_TAB[kk & (N - 1)]
    const tIn = bs + bd * PU * (1 - s)
    const tOut = bs + bd * (PU + (1 - PU) * s)
    if (c >= tIn && c <= tOut) return 0
    if (tOut < c) lastOut = Math.max(lastOut, tOut)
  }
  return lastOut > -1e8 ? c - lastOut : 1e4
}

const tmpSample: CoastSample = { H: 0, sdf: 0, Ta: 0, Tas: 0, E: 0, seagrass: 0, rubble: 0, crestDepth: 0 }
const tmpRunup: RunupState = { R: 0, u: 0, k: 0, A: 0, colliding: false }

/** その点の水際の状態（世界時刻 tAbs） */
export function waterlineAt(
  field: IslandField,
  x: number,
  z: number,
  tAbs: number,
): { R: number; covered: boolean; dry: number; k: number; u: number } {
  const s = field.coastAt(x, z, tmpSample)
  const tSw = mod(tAbs, CYC)
  const r = runup(tSw, s.Tas, s.E, x, z, tmpRunup)
  const dry = timeSinceUncovered(tSw, s.Tas, s.E, x, z, s.H)
  return { R: r.R, covered: s.H < r.R, dry, k: r.k, u: r.u }
}

/** 今の波の開始・最大・終わり（世界時刻） */
export function boreTimes(Tas: number, tAbs: number): { k: number; tStart: number; tPeak: number; tEnd: number } {
  const c = mod(mod(tAbs, CYC) - Tas, CYC)
  const k = boreIndex(c)
  const tStart = tAbs - (c - boreS(k))
  const d = D_TAB[k]
  return { k, tStart, tPeak: tStart + PU * d, tEnd: tStart + d }
}

/**
 * 視点の時刻を決める: 時刻 after 以降で、その点の振幅 A_k が minAmp 以上の最初の波が位相 u になる時刻。
 */
export function swashPhaseTime(
  field: IslandField,
  x: number,
  z: number,
  u: number,
  minAmp: number,
  after: number,
): number {
  const s = field.coastAt(x, z, { ...tmpSample })
  const c0 = mod(mod(after, CYC) - s.Tas, CYC)
  const k0 = boreIndex(c0)
  const base = after - (c0 - boreS(k0))
  for (let n = 0; n < 2 * N; n++) {
    const k = k0 + n
    const a = boreAmplitude(k, s.E, x, z)
    if (a < minAmp) continue
    const t = base + (boreS(k) - boreS(k0)) + u * D_TAB[k & (N - 1)]
    if (t >= after) return t
  }
  return after
}

/** 長い記憶の LUT の点の数（uSwBase の 4 個の vec4） */
export const SW_BASE_POINTS = 16
/** 長い記憶の時定数（s） */
const TAU_L = 120

function buildBaseline(): Float32Array {
  const out = new Float32Array(SW_BASE_POINTS)
  const lobes = [-1, -0.75, -0.5, -0.25, 0, 0.25, 0.5, 0.75, 1]
  for (let i = 0; i < SW_BASE_POINTS; i++) {
    const hN = (i * 1.2) / (SW_BASE_POINTS - 1)
    let reach = 0
    for (let k = 0; k < N; k++) {
      for (const l of lobes) if (AMP[k] * (1 + SWASH.LOBE_AMP * l) >= hN) reach += 1 / lobes.length
    }
    // その高さに届く波の頻度 λ のポアソン過程で、exp(−経過/τ) の平均は λτ/(1 + λτ)
    const lt = (reach / CYC) * TAU_L
    out[i] = lt / (1 + lt)
  }
  return out
}

/** 長い記憶の LUT（16 点、hN = 0〜1.2）。uSwBase に詰める */
export const SW_BASE: Float32Array = buildBaseline()

/** 長い記憶（τ_L = 120 s のポアソン平均）。hN = (H − RMIN·E) / ((RMAX − RMIN)·E)。GLSL の swBaseline と同じ */
export function baselineWet(hNorm: number): number {
  const x = (Math.min(1.2, Math.max(0, hNorm)) / 1.2) * (SW_BASE_POINTS - 1)
  const i = Math.floor(x)
  const f = x - i
  const a = SW_BASE[i]
  const b = SW_BASE[Math.min(i + 1, SW_BASE_POINTS - 1)]
  return a + (b - a) * f
}
