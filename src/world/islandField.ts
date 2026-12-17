/**
 * 島の場（Spec §3.2〜§3.6・§4.2）。決定的な解析関数 height(x, z) と、海岸の場のベイク（coastBake.ts）。
 *
 * - 汀線は原点を中心にした極座標の半径 shoreRadius(θ)（Spec §3.2 の式そのまま）。
 * - shoreParam は汀線からの符号付き距離（陸が正）。A2 で、Spec の「半径の差 × 法線への補正係数」の近似を、
 *   汀線の折れ線までの距離の格子（1 m、汀線から 40 m 以内は折れ線への厳密な距離、それより遠くは EDT を σ 3 m で
 *   ぼかした値）の双三次補間に置き換えた。半径の近似は、細かい凹凸（k = 9〜25）の補正係数が θ に沿って速く変わる
 *   ため、内陸とラグーンに中心からの放射状の縞が出て、砂嘴と尖った前浜の沖では礁嶺が半径方向に引き伸ばされた
 *   棘になっていた（A1 の申し送り）。距離の格子は、最初の呼び出しで原点から ±92 m の窓だけを同期で作り
 *   （World の最初の render の止まりを短くする。node で約 35 ms）、全体（±256 m）は jobs で約 3 ms ずつ作る
 *   （海岸の場のベイクの最初の段。窓の中の値は全体と同じ）。
 * - height は浜の細かい起伏・バームの肩・砂の小山・浸食崖・礁嶺と水路・礁斜面の溝・岬・潮だまり・サンゴの根を含む。
 *   θ だけの関数（バームの肩・礁嶺の凹凸・浸食崖・溝の位相）は 16384 点の表を線形補間で引く。
 * - heightCoast は岩の足元を足した高さ。海岸の場のベイクと heightHi だけが使う（当たりと height には入れない）。
 * - useIslandField は React 19 の use(promise)。ベイク中は Suspense。当たり・スポーンは解析関数だけで同期に作る。
 */
import { use } from 'react'
import type { DataTexture, Vector2, Vector3 } from 'three'
import { COAST, REEF, SEED, WADE_LIMIT_H, WAVE_DIR, WIND_DIR, WRACK_H, WRACK_H2 } from './constants'
import { bakeCoast, type CoastBakeResult } from './coastBake'
import { enqueue } from './jobs'
import { OUTCROP, ROCKS, SPAWN, TIDE_POOL } from './layout/core'
import { fbm2, fbmRing, vnoise2 } from './noise'
import { getQualityTier, type QualityTier } from './quality'
import { randRange, stream } from './rng'

// ---------------------------------------------------------------- 小さな関数

export function smoothstep(e0: number, e1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)))
  return t * t * (3 - 2 * t)
}

/** (−π, π] に折り返す */
export function wrapPi(a: number): number {
  const t = (a + Math.PI) % (2 * Math.PI)
  return (t <= 0 ? t + 2 * Math.PI : t) - Math.PI
}

/** 傾きを連続にする滑らかな最小（幅 k） */
export function smin(a: number, b: number, k = 1.5): number {
  const h = Math.max(k - Math.abs(a - b), 0) / k
  return Math.min(a, b) - (h * h * k) / 4
}

/** 傾きを連続にする滑らかな最大（幅 k） */
export function smax(a: number, b: number, k = 1.5): number {
  return -smin(-a, -b, k)
}

/** θ ∈ [a, b] で 1、両端の w の幅で滑らかに 0 */
function windowTheta(th: number, a: number, b: number, w: number): number {
  const t = wrapPi(th)
  return smoothstep(a, a + w, t) * (1 - smoothstep(b - w, b, t))
}

/** d ∈ [a, b] の中央で 1、両端で 0 の滑らかな山 */
function bump(d: number, a: number, b: number): number {
  const w = (b - a) * 0.3
  return smoothstep(a, a + w, d) * (1 - smoothstep(b - w, b, d))
}

// ---------------------------------------------------------------- 汀線（§3.2）

const AX = 58
const BZ = 32
const HARM: ReadonlyArray<readonly [number, number, number]> = [
  [3, 0.045, 1.1],
  [4, 0.03, 2.3],
  [5, 0.02, 0.4],
  [7, 0.012, 2.9],
]

function makeFineHarmonics(): Array<readonly [number, number, number]> {
  const r = stream(SEED, 'island/harm')
  const out: Array<readonly [number, number, number]> = []
  for (let k = 9; k <= 25; k++) out.push([k, 0.01 * Math.pow(9 / k, 0.6), r() * 2 * Math.PI])
  return out
}
const HARM_FINE = makeFineHarmonics()

/** 汀線の半径（解析式）。θ = atan2(z, x) */
export function shoreRadiusExact(theta: number): number {
  const c = Math.cos(theta)
  const s = Math.sin(theta)
  const re = 1 / Math.sqrt((c / AX) ** 2 + (s / BZ) ** 2)
  const east = Math.exp(-((wrapPi(theta) / 0.6) ** 2))
  let coarse = 0
  let fine = 0
  for (const [k, a, ph] of HARM) coarse += a * Math.cos(k * theta + ph)
  for (const [k, a, ph] of HARM_FINE) fine += a * Math.cos(k * theta + ph)
  const f = 1 + (1 - 0.5 * east) * coarse + (1 - 0.8 * east) * fine
  return (
    re * f +
    14 * Math.exp(-((wrapPi(theta - Math.PI) / 0.16) ** 2)) +
    6 * Math.exp(-((wrapPi(theta - 2.35) / 0.07) ** 2))
  )
}

// ---------------------------------------------------------------- θ の表

const TH_N = 16384
const TH_SCALE = TH_N / (2 * Math.PI)
/** 表の列: 0 汀線の半径、1 バームの肩の位置、2 礁嶺の凹凸、3 浸食崖の高さ、4 溝の位相の揺らぎ、5 cos θ、6 礁嶺までの距離 */
const TS = 7
const T_RS = 0
const T_BERM = 1
const T_CREST = 2
const T_SCARP = 3
const T_GROOVE = 4
const T_COS = 5
const T_REEF = 6

/** 汀線から礁嶺までの距離（南 125 m、北 65 m） */
export const reefDistance = (th: number) => 95 - 30 * Math.sin(th)

/** 水路（REEF.CHANNELS の 2 か所、幅 0.13 rad）で 1 */
function reefChannel(th: number): number {
  let v = 0
  for (const c of REEF.CHANNELS) v = Math.max(v, 1 - smoothstep(0.05, 0.08, Math.abs(wrapPi(th - c))))
  return v
}
const crestReliefExact = (th: number) => 0.25 * fbmRing(th, 18, 3) - 1.35 * reefChannel(th)
/** 浸食崖: θ ∈ [−0.85, −0.10]（東南東の約 35 m）で 0.4〜0.7 m、両端 0.08 rad で滑らかに 0 */
const scarpExact = (th: number) => (0.55 + 0.15 * fbmRing(th, 8, 2)) * windowTheta(th, -0.85, -0.1, 0.08)

const TH_TAB: Float64Array = (() => {
  const t = new Float64Array((TH_N + 1) * TS)
  for (let i = 0; i <= TH_N; i++) {
    const th = -Math.PI + (2 * Math.PI * i) / TH_N
    const o = i * TS
    t[o + T_RS] = shoreRadiusExact(th)
    // Spec の fbmRing(θ, 40, 2) は汀線に沿って約 0.9 m おきに肩の位置が 4 m 動き、放射状の細かい筋になるため 6 にした
    t[o + T_BERM] = 11 + 2 * fbmRing(th, 6, 2)
    t[o + T_CREST] = crestReliefExact(th)
    t[o + T_SCARP] = scarpExact(th)
    t[o + T_GROOVE] = 1.3 * fbmRing(th, 25, 2)
    t[o + T_COS] = Math.cos(th)
    t[o + T_REEF] = reefDistance(th)
  }
  return t
})()

/** θ の表を線形補間で引く（col は列の番号） */
function thTab(theta: number, col: number): number {
  const u = (wrapPi(theta) + Math.PI) * TH_SCALE
  let i = Math.floor(u)
  if (i >= TH_N) i = TH_N - 1
  if (i < 0) i = 0
  const f = u - i
  const o = i * TS + col
  return TH_TAB[o] + (TH_TAB[o + TS] - TH_TAB[o]) * f
}

/** 汀線の半径。θ = atan2(z, x) */
export function shoreRadius(theta: number): number {
  return thTab(theta, T_RS)
}

/** 浸食崖の高さ（θ だけの関数。0 は崖の無い方位） */
export function scarp(theta: number): number {
  return thTab(theta, T_SCARP)
}

/** 汀線の外向きの単位法線（θ の汀線の点で） */
export function shoreNormal(theta: number): [number, number] {
  const rs = shoreRadius(theta)
  const drs = (shoreRadius(theta + 1e-3) - shoreRadius(theta - 1e-3)) / 2e-3
  const c = Math.cos(theta)
  const s = Math.sin(theta)
  // 接線 T = r'(cos, sin) + r(−sin, cos)、外向き = (T.y, −T.x)
  const tx = drs * c - rs * s
  const tz = drs * s + rs * c
  const l = Math.hypot(tx, tz)
  return [tz / l, -tx / l]
}

// ---------------------------------------------------------------- 汀線までの距離の格子

const SD_HALF = COAST.HALF
const SD_N = 512
const SD_CELL = (2 * SD_HALF) / SD_N
/** 折れ線への厳密な距離を求める範囲（m） */
const SD_EXACT = 40
/** 遠くでぼかした値へ移す範囲（m） */
const SD_BLUR_FROM = 10
const SD_BLUR_TO = 16
const SD_BLUR_SIGMA = 3
/**
 * 同期で先に作る内側の窓の半幅（m）。World の最初の render で同期に高さを求めるもの（スポーン・立ち入りの境界・
 * 地面の当たり・境界の壁）は |x|, |z| ≤ 89 m に収まる（境界の多角形は |x| ≤ 85 m、当たりはその外 2.5 m と
 * セルの 1 m）。補間は 4×4 の画素を引くので、窓の縁から 2 画素の内側だけを窓で引ける。窓の外を全体より先に
 * 引いたときは全体を同期で作る（値は同じで、止まりが長くなるだけ）
 */
const SD_INNER_HALF = 92
/** 内側の窓の外へ広げて計算する幅（画素）。σ 3 m のぼかしの半径（9 画素）より広くし、窓の中の値を全体と同じにする */
const SD_MARGIN = 10
/** 内側の窓（画素）: [SD_IN0, SD_IN0 + SD_INN) */
const SD_IN0 = Math.round((SD_HALF - SD_INNER_HALF) / SD_CELL)
const SD_INN = Math.round((2 * SD_INNER_HALF) / SD_CELL)
/** 広げた範囲（画素）: [SD_R0, SD_R0 + SD_RN) */
const SD_R0 = SD_IN0 - SD_MARGIN
const SD_RN = SD_INN + 2 * SD_MARGIN

/** 全体（512²）。できるまでは null */
let SD: Float32Array | null = null
/** 内側の窓の値（SD_INN²）。全体の同じ画素と同じ値 */
let SD_IN: Float32Array | null = null
/** 広げた範囲のぼかす前の値（SD_RN²）。全体を作るときに写す */
let SD_RAW_R: Float32Array | null = null
let SD_MS = 0
let SD_FULL_MS = 0

/** 1 次元の二乗距離変換（Felzenszwalb–Huttenlocher）。idx に最寄りの点の番号を書く */
export function edt1d(f: Float64Array, n: number, d: Float64Array, idx: Int32Array, v: Int32Array, z: Float64Array): void {
  let k = 0
  v[0] = 0
  z[0] = -Infinity
  z[1] = Infinity
  for (let q = 1; q < n; q++) {
    let s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k])
    while (s <= z[k]) {
      k--
      s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k])
    }
    k++
    v[k] = q
    z[k] = s
    z[k + 1] = Infinity
  }
  k = 0
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++
    const dq = q - v[k]
    d[q] = dq * dq + f[v[k]]
    idx[q] = v[k]
  }
}

/** 大きな値（Infinity を使うと差が NaN になる） */
export const EDT_FAR = 1e20

/**
 * 2 次元の二乗距離変換（2 パス）。feature[c] が真の画素からの二乗距離（画素単位）と、最寄りの画素の番号を
 * d2・nearest に書く。行（列）の終わりで due() が真なら yield する。
 */
function* edt2dGen(feature: Uint8Array, n: number, d2: Float64Array, nearest: Int32Array, due: Due): Generator<void, void, void> {
  const rowOf = new Int32Array(n * n)
  const f = new Float64Array(n)
  const d = new Float64Array(n)
  const idx = new Int32Array(n)
  const v = new Int32Array(n)
  const z = new Float64Array(n + 1)
  // 列ごと（j の向き）
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) f[j] = feature[j * n + i] ? 0 : EDT_FAR
    edt1d(f, n, d, idx, v, z)
    for (let j = 0; j < n; j++) {
      d2[j * n + i] = d[j]
      rowOf[j * n + i] = idx[j]
    }
    if (due()) yield
  }
  // 行ごと（i の向き）
  for (let j = 0; j < n; j++) {
    const o = j * n
    for (let i = 0; i < n; i++) f[i] = d2[o + i]
    edt1d(f, n, d, idx, v, z)
    for (let i = 0; i < n; i++) {
      d2[o + i] = d[i]
      const ci = idx[i]
      nearest[o + i] = rowOf[o + ci] * n + ci
    }
    if (due()) yield
  }
}

/** 区切りの判定（真なら yield する） */
type Due = () => boolean
const NEVER: Due = () => false

/** 前の区切りから ms を過ぎたら真（真を返したときに時計を戻す） */
function sliceClock(ms: number): Due {
  let at = typeof performance !== 'undefined' ? performance.now() : 0
  return () => {
    const now = typeof performance !== 'undefined' ? performance.now() : 0
    if (now - at < ms) return false
    at = now
    return true
  }
}

/** 生成を最後まで同期で回す */
function drain(g: Generator<void, void, void>): void {
  while (!g.next().done) {
    // 区切りを無視して続ける
  }
}

/**
 * 分離可能なガウスぼかし（端は端の値を延ばす）を out に書く。行の終わりで due() が真なら yield する。
 * 端から r 画素より内側は添字の切り詰めを省く（同じ順で足すので値は切り詰める書き方と同じ）。
 */
function* gaussBlurGen(src: Float32Array, n: number, sigma: number, out: Float32Array, due: Due): Generator<void, void, void> {
  const r = Math.ceil(sigma * 3)
  const w = new Float64Array(2 * r + 1)
  let ws = 0
  for (let k = -r; k <= r; k++) {
    w[k + r] = Math.exp(-(k * k) / (2 * sigma * sigma))
    ws += w[k + r]
  }
  for (let k = 0; k < w.length; k++) w[k] /= ws
  const tmp = new Float32Array(n * n)
  const clampedRow = (o: number, i: number): number => {
    let s = 0
    for (let k = -r; k <= r; k++) {
      const ii = i + k < 0 ? 0 : i + k >= n ? n - 1 : i + k
      s += w[k + r] * src[o + ii]
    }
    return s
  }
  for (let j = 0; j < n; j++) {
    const o = j * n
    for (let i = 0; i < n; i++) {
      if (i < r || i >= n - r) {
        tmp[o + i] = clampedRow(o, i)
        continue
      }
      let s = 0
      const b = o + i - r
      for (let k = 0; k <= 2 * r; k++) s += w[k] * src[b + k]
      tmp[o + i] = s
    }
    if (due()) yield
  }
  for (let j = 0; j < n; j++) {
    const edge = j < r || j >= n - r
    for (let i = 0; i < n; i++) {
      let s = 0
      if (edge) {
        for (let k = -r; k <= r; k++) {
          const jj = j + k < 0 ? 0 : j + k >= n ? n - 1 : j + k
          s += w[k + r] * tmp[jj * n + i]
        }
      } else {
        let q = (j - r) * n + i
        for (let k = 0; k <= 2 * r; k++, q += n) s += w[k] * tmp[q]
      }
      out[j * n + i] = s
    }
    if (due()) yield
  }
}

/** 汀線の折れ線（約 8 cm おき） */
const SD_M = 4096
let SHORE_LINE: { px: Float64Array; pz: Float64Array } | null = null
function shoreLine(): { px: Float64Array; pz: Float64Array } {
  if (SHORE_LINE) return SHORE_LINE
  const px = new Float64Array(SD_M)
  const pz = new Float64Array(SD_M)
  for (let k = 0; k < SD_M; k++) {
    const th = -Math.PI + (2 * Math.PI * k) / SD_M
    const r = shoreRadius(th)
    px[k] = r * Math.cos(th)
    pz[k] = r * Math.sin(th)
  }
  SHORE_LINE = { px, pz }
  return SHORE_LINE
}

/** 写し取る範囲（画素の正方形 [i0, i0 + n)² とその値） */
interface RawKeep {
  i0: number
  n: number
  raw: Float32Array
}

/**
 * 正方形の範囲 [i0, i0 + nr)²（画素）のぼかす前の符号付き距離（陸が正）を result.out に書く。汀線から 40 m 以内は
 * 折れ線への厳密な距離、それより遠くは EDT の距離。汀線の画素がすべて範囲の中にあることが前提（無ければ null）。
 * keep の範囲の画素は keep の値を写す（同期で先に作った内側の窓を、全体を作るときに使い回す）。
 */
function* rawDistanceGen(i0: number, nr: number, keep: RawKeep | null, due: Due, result: { out: Float32Array | null }): Generator<void, void, void> {
  const { px, pz } = shoreLine()
  const M = SD_M
  const feature = new Uint8Array(nr * nr)
  const vertexOf = new Int32Array(nr * nr).fill(-1)
  for (let k = 0; k < M; k++) {
    const i = Math.floor((px[k] + SD_HALF) / SD_CELL) - i0
    const j = Math.floor((pz[k] + SD_HALF) / SD_CELL) - i0
    if (i < 0 || j < 0 || i >= nr || j >= nr) {
      result.out = null
      return
    }
    const c = j * nr + i
    feature[c] = 1
    vertexOf[c] = k
  }
  const d2 = new Float64Array(nr * nr)
  const nearest = new Int32Array(nr * nr)
  yield* edt2dGen(feature, nr, d2, nearest, due)
  const segDist2 = (x: number, z: number, k: number): number => {
    const k1 = (k + 1) % M
    const ax = px[k]
    const az = pz[k]
    const bx = px[k1] - ax
    const bz = pz[k1] - az
    const l2 = bx * bx + bz * bz
    let t = l2 > 0 ? ((x - ax) * bx + (z - az) * bz) / l2 : 0
    t = t < 0 ? 0 : t > 1 ? 1 : t
    const dx = x - ax - bx * t
    const dz = z - az - bz * t
    return dx * dx + dz * dz
  }
  const vDist2 = (x: number, z: number, k: number): number => {
    const kk = ((k % M) + M) % M
    const dx = x - px[kk]
    const dz = z - pz[kk]
    return dx * dx + dz * dz
  }
  const out = new Float32Array(nr * nr)
  const exact2 = (SD_EXACT / SD_CELL) ** 2
  // keep の範囲（この範囲の画素の番号で）
  const k0 = keep ? keep.i0 - i0 : 0
  const k1 = keep ? k0 + keep.n : 0
  for (let j = 0; j < nr; j++) {
    const z = -SD_HALF + (i0 + j + 0.5) * SD_CELL
    const keepRow = keep !== null && j >= k0 && j < k1
    for (let i = 0; i < nr; i++) {
      const c = j * nr + i
      if (keepRow && i >= k0 && i < k1) {
        out[c] = (keep as RawKeep).raw[(j - k0) * (keep as RawKeep).n + (i - k0)]
        continue
      }
      const x = -SD_HALF + (i0 + i + 0.5) * SD_CELL
      let dist: number
      if (d2[c] <= exact2) {
        // 最寄りの画素の折れ線の頂点から、距離が減る向きへ折れ線をたどる（汀線は滑らかなので局所の最小は 1 つ）
        let k = vertexOf[nearest[c]]
        let best = vDist2(x, z, k)
        for (;;) {
          const dd = vDist2(x, z, k + 1)
          if (dd >= best) break
          best = dd
          k++
        }
        for (;;) {
          const dd = vDist2(x, z, k - 1)
          if (dd >= best) break
          best = dd
          k--
        }
        k = ((k % M) + M) % M
        dist = Math.sqrt(Math.min(segDist2(x, z, k), segDist2(x, z, (k - 1 + M) % M)))
      } else {
        dist = Math.sqrt(d2[c]) * SD_CELL
      }
      const r = Math.hypot(x, z)
      const inside = r < shoreRadius(Math.atan2(z, x))
      out[c] = inside ? dist : -dist
    }
    if (due()) yield
  }
  result.out = out
}

/**
 * ぼかし: 汀線から 1.5〜4 m より離れた所は σ 1 m、10〜16 m より遠くは σ 3 m でぼかす。距離の場は湾と岬の
 * 曲率の中心から伸びる中軸で折れ（浜に岸と直交する筋が出る）、島の中央では背骨の稜線になるため、それを丸める。
 * 汀線のすぐ近くは厳密な値のまま（水際の位置を動かさない）。raw（n²）から新しい配列を返す
 */
function* smoothDistanceGen(raw: Float32Array, n: number, due: Due, result: { out: Float32Array | null }): Generator<void, void, void> {
  const near = new Float32Array(n * n)
  const blur = new Float32Array(n * n)
  yield* gaussBlurGen(raw, n, 1 / SD_CELL, near, due)
  yield* gaussBlurGen(raw, n, SD_BLUR_SIGMA / SD_CELL, blur, due)
  const out = new Float32Array(raw)
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const c = j * n + i
      const a = Math.abs(out[c])
      if (a <= 1.5) continue
      const v = out[c] + (near[c] - out[c]) * smoothstep(1.5, 4, a)
      out[c] = a <= SD_BLUR_FROM ? v : v + (blur[c] - v) * smoothstep(SD_BLUR_FROM, SD_BLUR_TO, a)
    }
    if (due()) yield
  }
  result.out = out
}

/**
 * 内側の窓を同期で作る（World の最初の render。node で約 35 ms）。広げた範囲 [SD_R0, SD_R0 + SD_RN)² で同じ手順を行い、
 * 縁から SD_MARGIN 画素の内側だけを使うので、全体を作ったときの同じ画素と同じ値になる。全体は jobs で続けて作る。
 */
function ensureInner(): void {
  if (SD || SD_IN) return
  const t0 = typeof performance !== 'undefined' ? performance.now() : 0
  const rr: { out: Float32Array | null } = { out: null }
  drain(rawDistanceGen(SD_R0, SD_RN, null, NEVER, rr))
  const raw = rr.out
  if (!raw) {
    // 汀線が窓に収まらない（起きない想定）。全体を同期で作る
    ensureFull()
    return
  }
  SD_RAW_R = raw
  const res: { out: Float32Array | null } = { out: null }
  drain(smoothDistanceGen(raw, SD_RN, NEVER, res))
  const sm = res.out as Float32Array
  const inner = new Float32Array(SD_INN * SD_INN)
  for (let j = 0; j < SD_INN; j++) {
    const o = (j + SD_MARGIN) * SD_RN + SD_MARGIN
    inner.set(sm.subarray(o, o + SD_INN), j * SD_INN)
  }
  SD_IN = inner
  SD_MS = (typeof performance !== 'undefined' ? performance.now() : 0) - t0
  void enqueue('shoreDistance', shoreDistanceReady())
}

/**
 * 全体を作る生成（jobs で約 3 ms ずつ）。内側の窓を作ったときの広げた範囲のぼかす前の値はそのまま写し、
 * 残りの画素を同じ手順で求めてからぼかす（窓の中の値は窓と同じになる）。
 */
function* buildFullGen(): Generator<void, void, void> {
  const n = SD_N
  const now = () => (typeof performance !== 'undefined' ? performance.now() : 0)
  let spent = 0
  let at = now()
  const due = sliceClock(3)
  // 計算の時間だけを数える（yield の間の待ちを除く）
  const step = function* (g: Generator<void, void, void>): Generator<void, void, void> {
    for (;;) {
      const done = g.next().done
      spent += now() - at
      if (done) return
      yield
      at = now()
    }
  }
  const rr: { out: Float32Array | null } = { out: null }
  const keep = SD_RAW_R ? { i0: SD_R0, n: SD_RN, raw: SD_RAW_R } : null
  yield* step(rawDistanceGen(0, n, keep, due, rr))
  at = now()
  const raw = rr.out
  if (!raw) throw new Error('the shoreline is outside the shore distance grid')
  const res: { out: Float32Array | null } = { out: null }
  yield* step(smoothDistanceGen(raw, n, due, res))
  SD = res.out
  SD_FULL_MS = spent
  SD_IN = null
  SD_RAW_R = null
}

let SD_GEN: Generator<void, void, void> | null = null

/** 全体を同期で作り終える（内側の窓の外を、全体ができる前に引いたとき） */
function ensureFull(): Float32Array {
  if (!SD_GEN && !SD) SD_GEN = buildFullGen()
  while (!SD && SD_GEN) if (SD_GEN.next().done) break
  if (!SD) throw new Error('shore distance grid was not built')
  return SD
}

/** 全体ができるまで区切りながら進める（jobs・海岸の場のベイクの最初の段） */
export function* shoreDistanceReady(): Generator<void, void, void> {
  if (SD) return
  ensureInner()
  if (!SD_GEN) SD_GEN = buildFullGen()
  while (!SD) {
    if (SD_GEN.next().done) break
    yield
  }
}

/** 距離の格子のうち、World の最初の render で同期に作った分の時間（ms、stats 用） */
export function shoreDistanceBuildMs(): number {
  return SD_MS
}

/** 距離の格子の全体を jobs で作った計算の時間（ms、stats 用） */
export function shoreDistanceFullMs(): number {
  return SD_FULL_MS
}

/** Catmull–Rom の重み */
function cr(t: number, out: Float64Array): void {
  out[0] = ((-0.5 * t + 1) * t - 0.5) * t
  out[1] = (1.5 * t - 2.5) * t * t + 1
  out[2] = ((-1.5 * t + 2) * t + 0.5) * t
  out[3] = (0.5 * t - 0.5) * t * t
}
const WX = new Float64Array(4)
const WZ = new Float64Array(4)

/**
 * 汀線からの符号付き距離（陸が正、m）。格子の外は半径の差。
 * 全体の格子ができる前は、内側の窓（原点から ±102 m）の中を同期で作った窓の値で引く（全体と同じ値）。
 * 窓の外を全体より先に引いたときは、全体を同期で作り終える。
 */
export function shoreParam(x: number, z: number): number {
  const gx = (x + SD_HALF) / SD_CELL - 0.5
  const gz = (z + SD_HALF) / SD_CELL - 0.5
  if (!(gx >= 1 && gz >= 1 && gx < SD_N - 2 && gz < SD_N - 2)) {
    return shoreRadius(Math.atan2(z, x)) - Math.hypot(x, z)
  }
  const i = Math.floor(gx)
  const j = Math.floor(gz)
  let g: Float32Array
  let n: number
  let oi = i
  let oj = j
  if (SD) {
    g = SD
    n = SD_N
  } else {
    if (!SD_IN) ensureInner()
    const ii = i - SD_IN0
    const jj = j - SD_IN0
    if (SD_IN && ii >= 1 && jj >= 1 && ii < SD_INN - 2 && jj < SD_INN - 2) {
      g = SD_IN
      n = SD_INN
      oi = ii
      oj = jj
    } else {
      g = ensureFull()
      n = SD_N
    }
  }
  cr(gx - i, WX)
  cr(gz - j, WZ)
  let s = 0
  for (let b = 0; b < 4; b++) {
    const o = (oj - 1 + b) * n + oi - 1
    s += WZ[b] * (WX[0] * g[o] + WX[1] * g[o + 1] + WX[2] * g[o + 2] + WX[3] * g[o + 3])
  }
  return s
}

/** 方位 θ の半直線の上で、汀線から d の点（shoreParam が d になる点を二分法で探す。d は陸が正） */
export function pointAtShoreDistance(theta: number, d: number): [number, number] {
  const c = Math.cos(theta)
  const s = Math.sin(theta)
  const rs = shoreRadius(theta)
  let rIn = Math.max(0.5, rs - Math.max(0, d) * 2 - 2)
  let rOut = rs + Math.max(0, -d) * 2 + 2
  for (let k = 0; k < 40; k++) {
    const m = 0.5 * (rIn + rOut)
    if (shoreParam(m * c, m * s) > d) rIn = m
    else rOut = m
  }
  const r = 0.5 * (rIn + rOut)
  return [r * c, r * s]
}

// ---------------------------------------------------------------- 断面と局所の地形（§3.3）

// θ の表の位置（height の 1 回の呼び出しの中で使い回す）
let TI = 0
let TF = 0
function setTheta(theta: number): void {
  const u = (theta + Math.PI) * TH_SCALE
  let i = Math.floor(u)
  if (i >= TH_N) i = TH_N - 1
  if (i < 0) i = 0
  TI = i * TS
  TF = u - i
}
function tv(col: number): number {
  const o = TI + col
  return TH_TAB[o] + (TH_TAB[o + TS] - TH_TAB[o]) * TF
}

/** setTheta の後に呼ぶ断面（r は原点からの距離） */
function profileAt(d: number, r: number): number {
  const b = 0.1 + 0.015 * tv(T_COS) * smoothstep(8, 28, r)
  if (d >= 0) {
    const bs = tv(T_BERM)
    const sc = tv(T_SCARP)
    let h = smin(d, 12, 1.5) * b + 0.1 * smoothstep(bs, bs + 3, d) + 1.9 * smoothstep(14, 34, d)
    // 浸食崖: 崖の前（d < 15）の上部の浜を削って下げる（後浜より前を低くする。崖の上の陸を持ち上げない）
    if (sc > 0) h -= sc * (1 - smoothstep(14.75, 15.25, d)) * smoothstep(6, 12, d)
    return h
  }
  const dR = tv(T_REEF)
  return (
    smax(d, -8, 1.5) * b -
    1.6 * smoothstep(-8, -40, d) +
    (1.95 + tv(T_CREST)) * Math.exp(-(((d + dR) / 11) ** 2)) -
    38.0 * smoothstep(-dR - 4, -dR - 55, d)
  )
}

/**
 * 汀線からの断面。th は点の方位、r は原点からの距離（浜の傾きの θ による違いを島の中央で消すのに使う。
 * 中央では θ が定まらず、12 m の前浜の高さに掛かる cos θ の項が中央の 1 点で不連続になるため）。
 */
export function profile(d: number, th: number, r = 100): number {
  setTheta(wrapPi(th))
  return profileAt(d, r)
}

/** ラグーン底のうねりを掛ける範囲（礁嶺の手前で消す） */
function lagoonMask(d: number, dR: number): number {
  return smoothstep(-dR + 12, -dR + 25, d)
}

export interface Hummock {
  x: number
  z: number
  h: number
  r: number
}

let HUMMOCKS: Hummock[] | null = null
function hummockList(): Hummock[] {
  if (HUMMOCKS) return HUMMOCKS
  const r = stream(SEED, 'island/hummocks')
  const out: Hummock[] = []
  for (let i = 0; i < 24; i++) {
    const th = randRange(r, -Math.PI, Math.PI)
    const d = randRange(r, 9, 16)
    const [x, z] = pointAtShoreDistance(th, d)
    out.push({ x, z, h: randRange(r, 0.15, 0.35), r: 1.2 })
  }
  HUMMOCKS = out
  return out
}
const WIND_N = (() => {
  const l = Math.hypot(WIND_DIR[0], WIND_DIR[1])
  return [WIND_DIR[0] / l, WIND_DIR[1] / l] as const
})()

/** 砂の小山。風下へ 1.5 倍に伸ばした距離の A·exp(−(r'/1.2)²) */
function hummocks(x: number, z: number): number {
  let h = 0
  for (const m of hummockList()) {
    const dx = x - m.x
    const dz = z - m.z
    if (dx * dx + dz * dz > 36) continue
    let a = dx * WIND_N[0] + dz * WIND_N[1]
    const c = -dx * WIND_N[1] + dz * WIND_N[0]
    if (a > 0) a /= 1.5
    h += m.h * Math.exp(-(a * a + c * c) / (m.r * m.r))
  }
  return h
}

/** 岩の岬。中心 (48, 8)、4.2·exp(−(r/6.2)²)·(1 + 0.25·fbm2(x/3, z/3)) */
function outcrop(x: number, z: number): number {
  const dx = x - OUTCROP.x
  const dz = z - OUTCROP.z
  const r2 = dx * dx + dz * dz
  if (r2 > 30 * 30) return 0
  return OUTCROP.height * Math.exp(-r2 / (OUTCROP.sigma * OUTCROP.sigma)) * (1 + 0.25 * fbm2(x / 3, z / 3, 3))
}

/** 潮だまり。中心 (55.5, 2.5)、半径 1.6 m、縁から 0.35 m 下げる */
function tidePool(x: number, z: number): number {
  const dx = x - TIDE_POOL.x
  const dz = z - TIDE_POOL.z
  if (dx * dx + dz * dz > TIDE_POOL.r * TIDE_POOL.r) return 0
  const r = Math.sqrt(dx * dx + dz * dz)
  return TIDE_POOL.depth * (1 - smoothstep(TIDE_POOL.r * 0.7, TIDE_POOL.r, r))
}

/** サンゴの根を除いた高さ（サンゴの根の振幅を決めるのに使う）。th は atan2(z, x)（(−π, π]） */
function heightNoBommies(x: number, z: number, d: number, th: number, r: number): number {
  setTheta(th)
  const dR = tv(T_REEF)
  let h = profileAt(d, r)
  // 掛ける範囲が 0 の所ではノイズを計算しない（同じ値で速い）
  if (d > -dR - 35 && d < -dR - 4) h += 0.6 * Math.sin(105 * th + tv(T_GROOVE)) * bump(d, -dR - 35, -dR - 4)
  if (d > 0.5 && d < 5.5) h += 0.05 * Math.cos(19 * th + 0.7) * bump(d, 0.5, 5.5)
  if (d > 1) h += 0.025 * fbm2(x / 2.5, z / 2.5, 2) * smoothstep(1, 4, d)
  if (d > 15) h += 0.25 * fbm2(x / 14, z / 14, 3) * smoothstep(15, 22, d)
  if (d < -12 && d > -dR + 12) h += 0.35 * fbm2(x / 22 + 40, z / 22, 3) * smoothstep(-12, -25, d) * lagoonMask(d, dR)
  if (d > 1 && d < 24) h += hummocks(x, z)
  h += outcrop(x, z) - tidePool(x, z)
  return h
}

interface Bommie {
  x: number
  z: number
  R: number
  amp: number
}
let BOMMIES: Bommie[] | null = null
function bommieList(): Bommie[] {
  if (BOMMIES) return BOMMIES
  const r = stream(SEED, 'island/bommies')
  const out: Bommie[] = []
  for (let i = 0; i < 14; i++) {
    const th = randRange(r, -Math.PI, Math.PI)
    const dR = reefDistance(th)
    const R = randRange(r, 3, 6)
    // Spec は中心を d ≤ −20 に置く。ここでは外縁まで d < BOMMIE_EDGE（−20）にする: d の傾きはラグーンで 1.033 以下
    // （0.7 m おきに測った最大）なので、中心を BOMMIE_EDGE − 1.05·R より沖にすれば円の中はすべて d < BOMMIE_EDGE。
    // 歩ける範囲と当たりの余白（d ≥ −19.2）にかからない
    const d = randRange(r, -dR + 15, BOMMIE_EDGE - 1.05 * R)
    const top = randRange(r, -1.2, -0.7)
    const [x, z] = pointAtShoreDistance(th, d)
    const th2 = Math.atan2(z, x)
    const amp = Math.max(0, top - heightNoBommies(x, z, shoreParam(x, z), th2, Math.hypot(x, z)))
    out.push({ x, z, R, amp })
  }
  BOMMIES = out
  return out
}

/** サンゴの根の外縁の d（m） */
const BOMMIE_EDGE = -20
/**
 * これより岸側（d ≥ BOMMIE_GATE）ではサンゴの根を調べない（円はすべて d < BOMMIE_EDGE なので値は同じ）。
 * サンゴの根の並びは汀線から 110 m 沖まで距離の格子を引くので、World の最初の render（当たりは d ≥ −19.2、
 * 立ち入りの境界は d ≥ −17）でそれを作らないため
 */
const BOMMIE_GATE = -19.6

/** サンゴの根（14 個、上面 −0.7〜−1.2 m、半径 3〜6 m）。歩ける範囲（d > −16）には置かない */
function bommies(x: number, z: number): number {
  let h = 0
  for (const b of bommieList()) {
    const dx = x - b.x
    const dz = z - b.z
    const r2 = dx * dx + dz * dz
    if (r2 > b.R * b.R) continue
    h = Math.max(h, b.amp * (1 - smoothstep(0.4 * b.R, b.R, Math.sqrt(r2))))
  }
  return h
}

/** 地形の高さ（解析関数）。当たり・スポーン・視点の高さが使う */
export function height(x: number, z: number): number {
  const d = shoreParam(x, z)
  const th = Math.atan2(z, x)
  const r = Math.hypot(x, z)
  let h = heightNoBommies(x, z, d, th, r)
  if (d < BOMMIE_GATE) h += bommies(x, z)
  return h
}

let ROCK_FOOT: Array<{ x: number; z: number; c: number; s: number; ax: number; az: number; plateau: number }> | null = null
function rockFoot() {
  if (!ROCK_FOOT) {
    ROCK_FOOT = ROCKS.map((r) => {
      const a = (r.yawDeg * Math.PI) / 180
      return { x: r.x, z: r.z, c: Math.cos(a), s: Math.sin(a), ax: 0.4 * r.size[0], az: 0.4 * r.size[2], plateau: r.top - 0.2 }
    })
  }
  return ROCK_FOOT
}

/**
 * 岩の足元を足した高さ（海岸の場のベイクと heightHi だけが使う）。岩ごとに GLB の境界の 0.8 倍の楕円の
 * 滑らかな台を「上面 − 0.2 m」まで持ち上げる。泡・遡上・露出度が岩を回り込み、岩の上には遡上の膜が乗らない。
 */
export function heightCoast(x: number, z: number): number {
  const h = height(x, z)
  const dx0 = x - OUTCROP.x
  const dz0 = z - OUTCROP.z
  if (dx0 * dx0 + dz0 * dz0 > 20 * 20) return h
  let out = h
  for (const f of rockFoot()) {
    const dx = x - f.x
    const dz = z - f.z
    // 物体の回転（+Y まわりに yaw）を戻して楕円の座標にする
    const lx = f.c * dx - f.s * dz
    const lz = f.s * dx + f.c * dz
    const q = Math.sqrt((lx / f.ax) ** 2 + (lz / f.az) ** 2)
    if (q >= 1) continue
    const fp = 1 - smoothstep(0.6, 1, q)
    if (f.plateau > h) out = Math.max(out, h + (f.plateau - h) * fp)
  }
  return out
}

// ---------------------------------------------------------------- 漂着物の帯（§4.2）

export function wrackH(x: number, z: number): number {
  return WRACK_H + 0.06 * (2 * vnoise2(x / 9, z / 9) - 1)
}
export function wrackH2(x: number, z: number): number {
  return WRACK_H2 + 0.06 * (2 * vnoise2(x / 9 + 31, z / 9) - 1)
}
export function wrackMask(x: number, z: number): number {
  return smoothstep(0.35, 0.6, 0.5 + 0.5 * fbm2(x / 7, z / 7, 3))
}

/** 露出度 E の解析版（汀線の外向きの法線と、うねりの来る向き） */
export function exposureAt(theta: number): number {
  const [nx, nz] = shoreNormal(theta)
  const wl = Math.hypot(WAVE_DIR[0], WAVE_DIR[1])
  const dot = -(nx * WAVE_DIR[0] + nz * WAVE_DIR[1]) / wl
  return 0.3 + 0.7 * smoothstep(-0.6, 0.8, dot)
}

// ---------------------------------------------------------------- 立ち入りの境界（§3.6）

/** 原点からの 128 本の半直線で、汀線から沖へ進んで最初に H < WADE_LIMIT_H になる点の多角形（反時計回り） */
export function computeWadeBoundary(rays = 128): Array<[number, number]> {
  const out: Array<[number, number]> = []
  for (let i = 0; i < rays; i++) {
    const th = -Math.PI + (2 * Math.PI * i) / rays
    const c = Math.cos(th)
    const s = Math.sin(th)
    let r0 = shoreRadius(th) - 2
    let r1 = r0
    for (let step = 0; step < 400; step++) {
      r1 = r0 + 0.5
      if (height(r1 * c, r1 * s) < WADE_LIMIT_H) break
      r0 = r1
    }
    for (let k = 0; k < 30; k++) {
      const m = 0.5 * (r0 + r1)
      if (height(m * c, m * s) < WADE_LIMIT_H) r1 = m
      else r0 = m
    }
    const r = 0.5 * (r0 + r1)
    out.push([r * c, r * s])
  }
  return out
}

let WADE: Array<[number, number]> | null = null
/** 立ち入りの境界（一度だけ計算して使い回す） */
export function wadeBoundary(): ReadonlyArray<[number, number]> {
  if (!WADE) WADE = computeWadeBoundary()
  return WADE
}

/**
 * 点が立ち入りの境界（wadeBoundary）の中にあるか。境界は原点からの等間隔の半直線の上の点を結んだ多角形で、原点に
 * ついて星形なので、点の方位の辺までの距離と比べるだけで決まる（insidePolygon と同じ答え、128 倍速い）。
 */
export function insideWade(x: number, z: number): boolean {
  const poly = wadeBoundary()
  const N = poly.length
  const r = Math.hypot(x, z)
  if (r === 0) return true
  const k = Math.floor(((Math.atan2(z, x) + Math.PI) / (2 * Math.PI)) * N) % N
  const [ax, az] = poly[k]
  const [bx, bz] = poly[(k + 1) % N]
  const ex = bx - ax
  const ez = bz - az
  // 半直線 r·(x, z)/r と辺 A→B の交点までの距離 = cross(A, B − A) / cross(dir, B − A)
  return r < (ax * ez - az * ex) / ((x / r) * ez - (z / r) * ex)
}

/** 点が多角形の中にあるか（交差数の偶奇） */
export function insidePolygon(poly: ReadonlyArray<readonly [number, number]>, x: number, z: number): boolean {
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, zi] = poly[i]
    const [xj, zj] = poly[j]
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside
  }
  return inside
}

/** 点から多角形の辺までの最短距離 */
export function distanceToPolygon(poly: ReadonlyArray<readonly [number, number]>, x: number, z: number): number {
  let best = Infinity
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [ax, az] = poly[j]
    const [bx, bz] = poly[i]
    const ex = bx - ax
    const ez = bz - az
    const l2 = ex * ex + ez * ez
    let t = l2 > 0 ? ((x - ax) * ex + (z - az) * ez) / l2 : 0
    t = t < 0 ? 0 : t > 1 ? 1 : t
    const dx = x - ax - ex * t
    const dz = z - az - ez * t
    best = Math.min(best, dx * dx + dz * dz)
  }
  return Math.sqrt(best)
}

// ---------------------------------------------------------------- スポーン

/** スポーンの足元と向き（同期、解析関数だけ）。yawDeg は 0〜360 */
export function computeSpawn(): { position: [number, number, number]; yawDeg: number } {
  const [x, z] = pointAtShoreDistance(SPAWN.theta, SPAWN.d)
  return { position: [x, height(x, z) + 0.05, z], yawDeg: ((SPAWN.yawDeg % 360) + 360) % 360 }
}

// ---------------------------------------------------------------- 表示メッシュの格子（Terrain/mesh.ts と共有）

/**
 * 表示メッシュの格子（Spec §5.A）。
 * - ±160 m の内を 2 m のブロックに分け、中心が d ≥ −18 のブロックは細かい格子（high 0.5 m / low 1 m）。
 *   それ以外は中間のセル（high 2 m / low 4 m）。high では中間のセルが 2 m のブロックそのもの。
 * - low で、細かいブロックを含む 4 m のセルの残りのブロックは 2 m のセルにする（Spec は 4 m だが、4 m のセルの一部だけを
 *   細かくはできない。A2 はセル全体を細かくしていたが、三角形が見込みの 40k より 6k 多かった）。
 * - ±160〜±256 m は high 8 m・low 16 m のセル（Spec は両ティア 8 m。low の三角形を見込みの 40k に収めるため。
 *   水深 5〜40 m の礁斜面と外洋の底で、low の視点からは水を通してほとんど見えない）。
 * - どの段も原点から刻んだ格子で、対角線はセルの (i, j) → (i+1, j+1)。
 * - 段の境目（細かい↔中間、±160 m の中間↔8 m）は、粗い側のセルを扇形にして細かい側の辺の頂点をすべて共有する
 *   （cellRing）。T 字の継ぎ目が無いので割れ目が出ず、スカートは要らない。A2 は細かい側の外周から 0.3 m 垂らした
 *   スカートで隠していたが、±160 m の継ぎ目では両側の辺の高さが最大 0.95 m 違い、割れ目から空が見えた（レビュー、
 *   2026-12-17）。扇形は中心の頂点のまわりに、角と細かい側の辺の頂点を反時計回り（上から見て）に並べる。
 */
export const MESH = { MID_HALF: 160, HALF: COAST.HALF, FAR: 8, FINE_D: -18, BLOCK: 2 } as const

export interface MeshGrid {
  tier: QualityTier
  /** 細かい格子の間隔 */
  fine: number
  /** 中間のセルの大きさ */
  mid: number
  /** 中間のセルの数（一辺） */
  nMid: number
  /** 中間のセルが細かいブロックを含むか（j·nMid + i、i は −160 m から） */
  fineMask: Uint8Array
  /** ±160〜±256 m のセルの大きさ（high 8 m・low 16 m） */
  far: number
  /** 2 m のブロックの数（一辺） */
  nBlock: number
  /** 2 m のブロックが細かい格子か（j·nBlock + i） */
  blockMask: Uint8Array
}

const MESH_GRIDS: Partial<Record<QualityTier, MeshGrid>> = {}

/** ティアの表示メッシュの格子（一度だけ作る） */
export function meshGrid(tier: QualityTier): MeshGrid {
  const cached = MESH_GRIDS[tier]
  if (cached) return cached
  const fine = tier === 'high' ? 0.5 : 1
  const mid = tier === 'high' ? 2 : 4
  const nMid = Math.round((2 * MESH.MID_HALF) / mid)
  const nBlock = Math.round((2 * MESH.MID_HALF) / MESH.BLOCK)
  const blockMask = new Uint8Array(nBlock * nBlock)
  for (let bj = 0; bj < nBlock; bj++) {
    for (let bi = 0; bi < nBlock; bi++) {
      const cx = -MESH.MID_HALF + (bi + 0.5) * MESH.BLOCK
      const cz = -MESH.MID_HALF + (bj + 0.5) * MESH.BLOCK
      if (shoreParam(cx, cz) >= MESH.FINE_D) blockMask[bj * nBlock + bi] = 1
    }
  }
  const per = Math.round(mid / MESH.BLOCK)
  const fineMask = new Uint8Array(nMid * nMid)
  for (let bj = 0; bj < nBlock; bj++) {
    for (let bi = 0; bi < nBlock; bi++) {
      if (blockMask[bj * nBlock + bi]) fineMask[Math.floor(bj / per) * nMid + Math.floor(bi / per)] = 1
    }
  }
  const far = tier === 'high' ? MESH.FAR : 2 * MESH.FAR
  const g: MeshGrid = { tier, fine, mid, nMid, fineMask, far, nBlock, blockMask }
  MESH_GRIDS[tier] = g
  return g
}

/** 点のある所の表示メッシュの格子の間隔（m）。細かいブロックは fine、細かいブロックを含む中間のセルの残りは 2 m */
export function meshStepAt(g: MeshGrid, x: number, z: number): number {
  const H = MESH.MID_HALF
  if (x >= -H && x < H && z >= -H && z < H) {
    const bi = Math.floor((x + H) / MESH.BLOCK)
    const bj = Math.floor((z + H) / MESH.BLOCK)
    if (g.blockMask[bj * g.nBlock + bi]) return g.fine
    const ci = Math.floor((x + H) / g.mid)
    const cj = Math.floor((z + H) / g.mid)
    return g.fineMask[cj * g.nMid + ci] ? MESH.BLOCK : g.mid
  }
  return g.far
}

/**
 * 辺 A → B（長さ s、軸に平行）の途中に置く頂点の、A からの距離の並び（0 と s を含まない）。外側の隣のセルの格子の
 * 間隔が s より細かい所だけ、その間隔で刻む。(ox, oz) は辺の外向きの単位ベクトル。
 */
function sideStops(g: MeshGrid, ax: number, az: number, bx: number, bz: number, s: number, ox: number, oz: number, out: number[]): void {
  out.length = 0
  const tx = (bx - ax) / s
  const tz = (bz - az) / s
  let pos = 0
  while (pos < s) {
    // 今の位置から少し先の、辺のすぐ外の点の格子の間隔
    const q = pos + 0.1
    const ns = meshStepAt(g, ax + tx * q + ox * 0.1, az + tz * q + oz * 0.1)
    if (ns >= s) return
    pos += ns
    if (pos < s - 1e-9) out.push(pos)
  }
}

const STOPS: number[] = []

/**
 * 表示メッシュのセル（左下 x0, z0、一辺 s）の外周の頂点（x, z を交互に並べる）。並びは (x0, z0) → (x0, z0+s) →
 * (x0+s, z0+s) → (x0+s, z0) で、各辺に細かい隣の頂点を挟む（上から見て反時計回り。法線 +Y の三角形の向き）。
 * 長さ 8（角の 4 点だけ）なら 2 つの三角形 (00, 01, 11)・(00, 11, 10)、それより長ければ中心の頂点のまわりの扇形。
 * mesh.ts（表示）と meshHeightAt（小物を置く高さ）が同じものを使う。
 */
export function cellRing(g: MeshGrid, x0: number, z0: number, s: number, out: number[]): number[] {
  out.length = 0
  const x1 = x0 + s
  const z1 = z0 + s
  out.push(x0, z0)
  sideStops(g, x0, z0, x0, z1, s, -1, 0, STOPS)
  for (const p of STOPS) out.push(x0, z0 + p)
  out.push(x0, z1)
  sideStops(g, x0, z1, x1, z1, s, 0, 1, STOPS)
  for (const p of STOPS) out.push(x0 + p, z1)
  out.push(x1, z1)
  sideStops(g, x1, z1, x1, z0, s, 1, 0, STOPS)
  for (const p of STOPS) out.push(x1, z1 - p)
  out.push(x1, z0)
  sideStops(g, x1, z0, x0, z0, s, 0, -1, STOPS)
  for (const p of STOPS) out.push(x1 - p, z0)
  return out
}

// ---------------------------------------------------------------- 場（ベイクの結果）

export interface CoastSample {
  H: number
  sdf: number
  Ta: number
  Tas: number
  E: number
  seagrass: number
  rubble: number
  crestDepth: number
}

export interface IslandField {
  /** 解析関数（遅い。1 回 約 0.2 µs） */
  height(x: number, z: number): number
  /** ベイク済みの双線形（heightCoast。範囲外は解析関数） */
  heightAt(x: number, z: number): number
  /** ティアの表示メッシュと同じ格子・同じ対角線の三角形の補間（小物・カニ・痕跡を置く） */
  meshHeightAt(x: number, z: number): number
  normalAt(x: number, z: number, out: Vector3): Vector3
  meshNormalAt(x: number, z: number, out: Vector3): Vector3
  coastAt(x: number, z: number, out: CoastSample): CoastSample
  shoreParam(x: number, z: number): number
  /** 最寄りの汀線の点（coastA の EDT の最寄りの画素を、汀線へ H/|∇H| で寄せた点） */
  nearestShore(x: number, z: number, out: Vector2): Vector2
  /** WRACK_H + 0.06·(2·vnoise2(x/9, z/9) − 1) */
  wrackH(x: number, z: number): number
  /** WRACK_H2 + 0.06·(2·vnoise2(x/9 + 31, z/9) − 1) */
  wrackH2(x: number, z: number): number
  /** smoothstep(0.35, 0.6, 0.5 + 0.5·fbm2(x/7, z/7, 3))。30〜45 % が 0 の切れ目 */
  wrackMask(x: number, z: number): number
  /** 帯の等高線上の点（切れ目を除く。G・D） */
  wrackPoints(spacing: number, older?: boolean): Array<[number, number]>
  readonly hummocks: ReadonlyArray<{ x: number; z: number; h: number; r: number }>
  /** 浸食崖の上の縁の点（E の根）。[x, z, y] */
  scarpPoints(spacing: number): Array<[number, number, number]>
  readonly textures: { coastA: DataTexture; coastB: DataTexture; heightHi: DataTexture }
  readonly wadeBoundary: ReadonlyArray<[number, number]>
  readonly bakeMs: number
  /** ベイクの段ごとの計算の時間（ms、stats 用） */
  readonly bakeStages: Readonly<Record<string, number>>
}

const HI_N = COAST.HI_RES
const HI_STEP = (2 * COAST.HI_HALF) / HI_N
const A_N = COAST.RES
const A_STEP = (2 * COAST.HALF) / A_N

function makeField(bake: CoastBakeResult): IslandField {
  const hi = bake.heightHi
  const a = bake.coastA
  const b = bake.coastB

  const heightAt = (x: number, z: number): number => {
    const gx = (x + COAST.HI_HALF) / HI_STEP - 0.5
    const gz = (z + COAST.HI_HALF) / HI_STEP - 0.5
    if (!(gx >= 0 && gz >= 0 && gx < HI_N - 1 && gz < HI_N - 1)) return heightCoast(x, z)
    const i = Math.floor(gx)
    const j = Math.floor(gz)
    const fx = gx - i
    const fz = gz - j
    const k = j * HI_N + i
    const h00 = hi[k]
    const h10 = hi[k + 1]
    const h01 = hi[k + HI_N]
    const h11 = hi[k + HI_N + 1]
    return (h00 + (h10 - h00) * fx) * (1 - fz) + (h01 + (h11 - h01) * fx) * fz
  }

  const grid = () => meshGrid(getQualityTier())

  const ring: number[] = []

  /** 扇形のセルの中の点の、扇形の三角形 (中心, ring[k], ring[k+1]) の補間 */
  const fanInterp = (x: number, z: number, x0: number, z0: number, s: number, gradOut: Float64Array | null): number => {
    const half = 0.5 * s
    const cx = x0 + half
    const cz = z0 + half
    const hc = heightAt(cx, cz)
    const dx = x - cx
    const dz = z - cz
    const m = Math.max(Math.abs(dx), Math.abs(dz))
    // 中心から点の向きへ伸ばした半直線が外周と交わる点の、外周に沿った位置 u（ring の並びと同じ向き、0〜4s）
    const perim = (px: number, pz: number): number => {
      if (px <= x0 + 1e-9) return pz - z0
      if (pz >= z0 + s - 1e-9) return s + (px - x0)
      if (px >= x0 + s - 1e-9) return 2 * s + (z0 + s - pz)
      return 3 * s + (x0 + s - px)
    }
    let u = 0
    if (m > 0) u = perim(cx + (dx * half) / m, cz + (dz * half) / m)
    const n = ring.length / 2
    let k = n - 1
    for (let q = 0; q < n; q++) {
      const uq = perim(ring[2 * q], ring[2 * q + 1])
      const un = q + 1 < n ? perim(ring[2 * q + 2], ring[2 * q + 3]) : 4 * s
      if (u >= uq && u < un) {
        k = q
        break
      }
    }
    const ax = ring[2 * k]
    const az = ring[2 * k + 1]
    const k1 = (k + 1) % n
    const bx = ring[2 * k1]
    const bz = ring[2 * k1 + 1]
    const ha = heightAt(ax, az)
    const hb = heightAt(bx, bz)
    // p = c + α(a − c) + β(b − c)
    const e1x = ax - cx
    const e1z = az - cz
    const e2x = bx - cx
    const e2z = bz - cz
    const det = e1x * e2z - e1z * e2x
    const alpha = (dx * e2z - dz * e2x) / det
    const beta = (e1x * dz - e1z * dx) / det
    if (gradOut) {
      // h = hc + α(ha − hc) + β(hb − hc) の x・z の微分
      const da = ha - hc
      const db = hb - hc
      gradOut[0] = (e2z * da - e1z * db) / det
      gradOut[1] = (-e2x * da + e1x * db) / det
    }
    return hc + alpha * (ha - hc) + beta * (hb - hc)
  }

  /** 表示メッシュの三角形の頂点の高さで補間する。gradOut があれば三角形の傾き（∂h/∂x, ∂h/∂z）を書く */
  const meshInterp = (x: number, z: number, gradOut: Float64Array | null): number => {
    const g = grid()
    const s = meshStepAt(g, x, z)
    const i = Math.floor(x / s)
    const j = Math.floor(z / s)
    const fx = x / s - i
    const fz = z / s - j
    const x0 = i * s
    const z0 = j * s
    // 細かい隣と接するセルは扇形（cellRing）。細かい格子のセルは隣より粗くないので扇形にならない
    if (s > g.fine && cellRing(g, x0, z0, s, ring).length > 8) return fanInterp(x, z, x0, z0, s, gradOut)
    const h00 = heightAt(x0, z0)
    const h11 = heightAt(x0 + s, z0 + s)
    if (fz >= fx) {
      // 三角形 (00, 01, 11): ∂h/∂x = (h11 − h01)/s、∂h/∂z = (h01 − h00)/s
      const h01 = heightAt(x0, z0 + s)
      if (gradOut) {
        gradOut[0] = (h11 - h01) / s
        gradOut[1] = (h01 - h00) / s
      }
      return h00 + (h11 - h01) * fx + (h01 - h00) * fz
    }
    const h10 = heightAt(x0 + s, z0)
    if (gradOut) {
      gradOut[0] = (h10 - h00) / s
      gradOut[1] = (h11 - h10) / s
    }
    return h00 + (h10 - h00) * fx + (h11 - h10) * fz
  }
  const grad = new Float64Array(2)

  const meshHeightAt = (x: number, z: number): number => meshInterp(x, z, null)

  const normalAt = (x: number, z: number, out: Vector3): Vector3 => {
    const e = 0.25
    const dx = heightAt(x + e, z) - heightAt(x - e, z)
    const dz = heightAt(x, z + e) - heightAt(x, z - e)
    return out.set(-dx, 2 * e, -dz).normalize()
  }

  const meshNormalAt = (x: number, z: number, out: Vector3): Vector3 => {
    meshInterp(x, z, grad)
    return out.set(-grad[0], 1, -grad[1]).normalize()
  }

  const coastAt = (x: number, z: number, out: CoastSample): CoastSample => {
    const gx = (x + COAST.HALF) / A_STEP - 0.5
    const gz = (z + COAST.HALF) / A_STEP - 0.5
    if (!(gx >= 0 && gz >= 0 && gx < A_N - 1 && gz < A_N - 1)) {
      out.H = -60
      out.sdf = -300
      out.Ta = 0
      out.Tas = 0
      out.E = 0
      out.seagrass = 0
      out.rubble = 0
      out.crestDepth = 0
      return out
    }
    const i = Math.floor(gx)
    const j = Math.floor(gz)
    const fx = gx - i
    const fz = gz - j
    const w00 = (1 - fx) * (1 - fz)
    const w10 = fx * (1 - fz)
    const w01 = (1 - fx) * fz
    const w11 = fx * fz
    const k00 = (j * A_N + i) * 4
    const k10 = k00 + 4
    const k01 = k00 + A_N * 4
    const k11 = k01 + 4
    const lerpA = (c: number) => a[k00 + c] * w00 + a[k10 + c] * w10 + a[k01 + c] * w01 + a[k11 + c] * w11
    const lerpB = (c: number) => (b[k00 + c] * w00 + b[k10 + c] * w10 + b[k01 + c] * w01 + b[k11 + c] * w11) / 255
    out.H = lerpA(0)
    out.sdf = lerpA(1)
    out.Ta = lerpA(2)
    out.Tas = lerpA(3)
    out.E = lerpB(0)
    out.seagrass = lerpB(1)
    out.rubble = lerpB(2)
    out.crestDepth = lerpB(3) * 2
    return out
  }

  const nearestShore = (x: number, z: number, out: Vector2): Vector2 => {
    const i = Math.min(A_N - 1, Math.max(0, Math.floor((x + COAST.HALF) / A_STEP)))
    const j = Math.min(A_N - 1, Math.max(0, Math.floor((z + COAST.HALF) / A_STEP)))
    const k = (j * A_N + i) * 2
    return out.set(bake.shorePoint[k], bake.shorePoint[k + 1])
  }

  const wrackPoints = (spacing: number, older = false): Array<[number, number]> => {
    const pts: Array<[number, number]> = []
    let th = -Math.PI
    while (th < Math.PI) {
      const rs = shoreRadius(th)
      if (exposureAt(th) >= 0.6) {
        // d ∈ [0, 14] で heightCoast − 帯の高さ が 0 になる点を二分法で探す
        const c = Math.cos(th)
        const s = Math.sin(th)
        const f = (r: number) => heightCoast(r * c, r * s) - (older ? wrackH2(r * c, r * s) : wrackH(r * c, r * s))
        let rOut = rs
        let rIn = Math.max(1, rs - 16)
        if (f(rOut) < 0 && f(rIn) > 0) {
          for (let k = 0; k < 24; k++) {
            const m = 0.5 * (rIn + rOut)
            if (f(m) < 0) rOut = m
            else rIn = m
          }
          const r = 0.5 * (rIn + rOut)
          const x = r * c
          const z = r * s
          if (wrackMask(x, z) > 0.5) pts.push([x, z])
        }
      }
      th += spacing / Math.max(rs, 1)
    }
    return pts
  }

  const scarpPoints = (spacing: number): Array<[number, number, number]> => {
    const pts: Array<[number, number, number]> = []
    let th = -0.85
    while (th <= -0.1) {
      if (scarp(th) > 0.05) {
        const [x, z] = pointAtShoreDistance(th, 15.25)
        pts.push([x, z, height(x, z)])
      }
      th += spacing / Math.max(shoreRadius(th) - 15, 1)
    }
    return pts
  }

  return {
    height,
    heightAt,
    meshHeightAt,
    normalAt,
    meshNormalAt,
    coastAt,
    shoreParam,
    nearestShore,
    wrackH,
    wrackH2,
    wrackMask,
    wrackPoints,
    hummocks: hummockList(),
    scarpPoints,
    textures: bake.textures,
    wadeBoundary: wadeBoundary(),
    bakeMs: bake.bakeMs,
    bakeStages: bake.stages,
  }
}

let fieldPromise: Promise<IslandField> | null = null
let fieldValue: IslandField | null = null

/** 場のベイクを始め（2 回目以降は同じ Promise）、終わったら場を返す */
export function loadIslandField(): Promise<IslandField> {
  if (!fieldPromise) {
    fieldPromise = bakeCoast({ heightCoast, shoreParam, reefDistance, prepare: shoreDistanceReady }).then((bake) => {
      fieldValue = makeField(bake)
      return fieldValue
    })
  }
  return fieldPromise
}

/** React 19 の use(promise)。ベイク中は Suspense */
export function useIslandField(): IslandField {
  return use(loadIslandField())
}

/** ベイクが終わっていれば場、まだなら null */
export function getIslandField(): IslandField | null {
  return fieldValue
}
