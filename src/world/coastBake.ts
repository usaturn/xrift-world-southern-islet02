/**
 * 海岸の場のベイク（Spec §3.5）。読み込み時に CPU で一度だけ作り、jobs.ts のキューで 8 ms ずつ進める（Worker は使わない）。
 *
 * - coastA: RGBA32F、NEAREST、±256 m、512²。R = 高さ H（heightCoast）、G = 汀線までの符号付き距離（陸が正。
 *   2 パスの Felzenszwalb EDT、2 texel 以内は H/|∇H| で補正）、B = 波の到達時刻 Ta − TaMin（s）、
 *   A = 最寄りの汀線の点の Ta − TaMin（Tas）
 * - coastB: RGBA8、LINEAR、±256 m、512²。R = 露出度 E、G = 海草、B = サンゴ片・岩、A = 上流の礁嶺の水深 / 2 m
 *   （0 は「40 m 以内の上流に礁嶺が無い」。礁嶺がある所は 1/255 以上）
 * - heightHi: R16F（DataUtils.toHalfFloat）、LINEAR、±96 m、768²。heightCoast
 *
 * 手順:
 * 1. heightHi（768²）と H（512²、±96 m の内は heightHi の双線形）を焼く。
 * 2. 外海とつながった H ≤ 0 の画素を海、それ以外を陸にし（陸の中の潮だまりは陸に入れる）、陸と海それぞれから
 *    反対側の画素への EDT と最寄りの画素を求める。境目の画素の汀線の点は、画素の中心から H/|∇H|·∇H/|∇H| だけ寄せた点。
 * 3. Ta: 256²（2 m）の fast marching。速さ c = min(√(g·max(h, 0.03)), g·T/2π)。深い所（c が沖の速さに届く所）は
 *    平面波 dot(x, WAVE_DIR)/c_deep で固定する。512² へ双線形で広げる。
 * 4. Tas: 境目の画素ごとに、汀線の点から沖へ 3 m の点の Ta を取り、汀線に沿って σ 6 m でならしてから（2 m の格子の fast marching と法線の揺れで、汀線に沿って
 *    数 m おきに ±0.4 s の細かい揺れがあり、遡上の先端がぎざぎざになるため）、
 *    最寄りの境目の画素を通して全画素へ写し、σ 1.5 m でならす（陸側も同じ値。遡上 R は岸に直交する線の上で一定になる）。
 *    汀線の点の Ta そのものは、汀線で速さが 0.54 m/s まで落ちて岸に直交する向きの傾きが大きく、画素の階段が
 *    そのまま 1 s 前後の段になるため、少し沖の値を使う（Ta の定数のずれは遡上の位相に効かない）。
 * 5. E: 境目の画素の外向きの法線と −WAVE_DIR から 0.3 + 0.7·smoothstep(−0.6, 0.8, ·)、汀線に沿って σ 5 m でならす。
 * 6. 上流の礁嶺の水深: 各点から波の来る向き（−∇Ta。深い所では −WAVE_DIR と同じ）へ 40 m まで 1 m おきにたどり、
 *    礁嶺（exp(−((d + dR)/11)²) > 0.5）の最も浅い水深を入れる。
 * 7. 海草はラグーンの水深 1.2〜2.8 m の斑、サンゴ片・岩は礁嶺の帯・サンゴの根の周り・岬の岩の足元。
 */
import {
  ClampToEdgeWrapping,
  DataTexture,
  DataUtils,
  FloatType,
  HalfFloatType,
  LinearFilter,
  NearestFilter,
  NoColorSpace,
  RedFormat,
  RGBAFormat,
  UnsignedByteType,
} from 'three'
import { COAST, SWASH, WAVE_DIR } from './constants'
import { enqueue } from './jobs'
import { OUTCROP } from './layout/core'
import { fbm2 } from './noise'

export interface CoastBakeInput {
  heightCoast(x: number, z: number): number
  shoreParam(x: number, z: number): number
  reefDistance(theta: number): number
  /** ベイクの前に区切りながら済ませる準備（汀線までの距離の格子の全体） */
  prepare?: () => Generator<void, void, void>
}

export interface CoastBakeResult {
  /** coastA の Float32Array（512² × 4） */
  coastA: Float32Array
  /** coastB の Uint8Array（512² × 4） */
  coastB: Uint8Array
  /** heightHi の値（768²、Float32 で JS 側に残す） */
  heightHi: Float32Array
  /** 画素ごとの最寄りの汀線の点（512² × 2、x・z） */
  shorePoint: Float32Array
  textures: { coastA: DataTexture; coastB: DataTexture; heightHi: DataTexture }
  /** ベイクの計算に使った時間の合計（ms、キューの待ちを含まない） */
  bakeMs: number
  /** 始めから終わりまでの壁時計の時間（ms） */
  wallMs: number
  /** 段ごとの計算の時間（ms、stats 用） */
  stages: Record<string, number>
}

const G = 9.81

function texture(
  data: Float32Array | Uint8Array | Uint16Array,
  n: number,
  format: typeof RGBAFormat | typeof RedFormat,
  type: typeof FloatType | typeof UnsignedByteType | typeof HalfFloatType,
  filter: typeof NearestFilter | typeof LinearFilter,
): DataTexture {
  const t = new DataTexture(data, n, n, format, type)
  t.colorSpace = NoColorSpace
  t.magFilter = filter
  t.minFilter = filter
  t.wrapS = ClampToEdgeWrapping
  t.wrapT = ClampToEdgeWrapping
  t.generateMipmaps = false
  t.flipY = false
  t.needsUpdate = true
  return t
}

/** 1 次元の二乗距離変換（最寄りの点の番号つき） */
function edt1d(f: Float64Array, n: number, d: Float64Array, idx: Int32Array, v: Int32Array, z: Float64Array): void {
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

const FAR = 1e20

/**
 * 区切りの時計。計算の時間だけを数え（キューの待ちを除く）、前の区切りから SLICE_MS を過ぎたら区切る。
 * 生成の中で `if (sl.due()) { sl.pause(); yield; sl.resume() }` と書く（1 回の next() を数 ms に収める。
 * jobs.ts は 8 ms の予算の中で next() を繰り返すので、1 回が長いとその分だけフレームが止まる）。
 */
class Slicer {
  cpu = 0
  private at = performance.now()
  due(): boolean {
    return performance.now() - this.at > SLICE_MS
  }
  pause(): void {
    this.cpu += performance.now() - this.at
  }
  resume(): void {
    this.at = performance.now()
  }
  /** 計算の時間の合計（ms） */
  now(): number {
    return this.cpu + (performance.now() - this.at)
  }
}

/** 1 回の next() の目安（ms） */
const SLICE_MS = 3

/** 2 パスの EDT。feature の画素からの二乗距離と最寄りの画素。行ごとに区切りを調べる */
function* edt2d(feature: Uint8Array, n: number, d2: Float64Array, nearest: Int32Array, sl: Slicer): Generator<void, void, void> {
  const rowOf = new Int32Array(n * n)
  const f = new Float64Array(n)
  const d = new Float64Array(n)
  const idx = new Int32Array(n)
  const v = new Int32Array(n)
  const z = new Float64Array(n + 1)
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) f[j] = feature[j * n + i] ? 0 : FAR
    edt1d(f, n, d, idx, v, z)
    for (let j = 0; j < n; j++) {
      d2[j * n + i] = d[j]
      rowOf[j * n + i] = idx[j]
    }
    if (sl.due()) {
      sl.pause()
      yield
      sl.resume()
    }
  }
  for (let j = 0; j < n; j++) {
    const o = j * n
    for (let i = 0; i < n; i++) f[i] = d2[o + i]
    edt1d(f, n, d, idx, v, z)
    for (let i = 0; i < n; i++) {
      d2[o + i] = d[i]
      const ci = idx[i]
      nearest[o + i] = rowOf[o + ci] * n + ci
    }
    if (sl.due()) {
      sl.pause()
      yield
      sl.resume()
    }
  }
}

/** ガウスの重み（半径 ⌈3σ⌉、正規化しない） */
function gaussWeights(sigma: number): { r: number; w: Float64Array } {
  const r = Math.ceil(sigma * 3)
  const w = new Float64Array(2 * r + 1)
  for (let k = -r; k <= r; k++) w[k + r] = Math.exp(-(k * k) / (2 * sigma * sigma))
  return { r, w }
}

/**
 * 全画素が値を持つガウスぼかし（正規化した畳み込み。格子の外は値を持たない）。重みの和は列と行の積
 * （横の和 hs[i] × 縦の和 vs[j]）なので、値の畳み込みだけを行い、最後に割る。
 */
function* normalizedBlur(val: Float32Array, n: number, sigma: number, out: Float32Array, sl: Slicer): Generator<void, void, void> {
  const { r, w } = gaussWeights(sigma)
  const hs = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    for (let k = i < r ? -i : -r, k1 = i > n - 1 - r ? n - 1 - i : r; k <= k1; k++) hs[i] += w[k + r]
  }
  const tv = new Float64Array(n * n)
  for (let j = 0; j < n; j++) {
    const o = j * n
    for (let i = 0; i < n; i++) {
      const k0 = i < r ? -i : -r
      const k1 = i > n - 1 - r ? n - 1 - i : r
      let sv = 0
      for (let k = k0; k <= k1; k++) sv += w[k + r] * val[o + i + k]
      tv[o + i] = sv
    }
    if (sl.due()) {
      sl.pause()
      yield
      sl.resume()
    }
  }
  for (let j = 0; j < n; j++) {
    const k0 = j < r ? -j : -r
    const k1 = j > n - 1 - r ? n - 1 - j : r
    // 縦の重みの和（横と同じ形）
    const vsj = hs[j]
    for (let i = 0; i < n; i++) {
      let sv = 0
      let c = (j + k0) * n + i
      for (let k = k0; k <= k1; k++, c += n) sv += w[k + r] * tv[c]
      out[j * n + i] = sv / (hs[i] * vsj)
    }
    if (sl.due()) {
      sl.pause()
      yield
      sl.resume()
    }
  }
}

/**
 * 値を持つ画素が list だけのガウスぼかし（正規化した畳み込み）を、list の画素でだけ求める（他の画素は 0 のまま）。
 * 横は list の画素から行の近くへ配り、縦は list の画素で集める。汀線に沿ったならし（境目の画素の値を、
 * 境目の画素でだけ読む）に使う。
 */
function* sparseBlur(val: Float32Array, list: readonly number[], n: number, sigma: number, out: Float32Array, sl: Slicer): Generator<void, void, void> {
  const { r, w } = gaussWeights(sigma)
  const tv = new Float64Array(n * n)
  const tm = new Float64Array(n * n)
  for (let q = 0; q < list.length; q++) {
    const c = list[q]
    const i = c % n
    const v = val[c]
    const k0 = i < r ? -i : -r
    const k1 = i > n - 1 - r ? n - 1 - i : r
    for (let k = k0; k <= k1; k++) {
      tv[c + k] += w[k + r] * v
      tm[c + k] += w[k + r]
    }
    if ((q & 1023) === 1023 && sl.due()) {
      sl.pause()
      yield
      sl.resume()
    }
  }
  for (let q = 0; q < list.length; q++) {
    const c = list[q]
    const i = c % n
    const j = (c - i) / n
    const k0 = j < r ? -j : -r
    const k1 = j > n - 1 - r ? n - 1 - j : r
    let sv = 0
    let sm = 0
    let cc = (j + k0) * n + i
    for (let k = k0; k <= k1; k++, cc += n) {
      sv += w[k + r] * tv[cc]
      sm += w[k + r] * tm[cc]
    }
    out[c] = sm > 1e-9 ? sv / sm : 0
    if ((q & 1023) === 1023 && sl.due()) {
      sl.pause()
      yield
      sl.resume()
    }
  }
}

/** 最小ヒープ（同じ画素を何度入れてもよい。古い値は取り出したときに捨てる） */
class MinHeap {
  private key: Float64Array
  private val: Int32Array
  size = 0
  constructor(cap: number) {
    this.key = new Float64Array(cap)
    this.val = new Int32Array(cap)
  }
  push(k: number, v: number): void {
    if (this.size >= this.key.length) {
      const nk = new Float64Array(this.key.length * 2)
      nk.set(this.key)
      const nv = new Int32Array(this.val.length * 2)
      nv.set(this.val)
      this.key = nk
      this.val = nv
    }
    let i = this.size++
    while (i > 0) {
      const p = (i - 1) >> 1
      if (this.key[p] <= k) break
      this.key[i] = this.key[p]
      this.val[i] = this.val[p]
      i = p
    }
    this.key[i] = k
    this.val[i] = v
  }
  /** 取り出した値を返し、キーは topKey に置く */
  topKey = 0
  pop(): number {
    const v0 = this.val[0]
    this.topKey = this.key[0]
    const n = --this.size
    if (n > 0) {
      const k = this.key[n]
      const v = this.val[n]
      let i = 0
      for (;;) {
        const l = 2 * i + 1
        if (l >= n) break
        const r = l + 1
        const c = r < n && this.key[r] < this.key[l] ? r : l
        if (this.key[c] >= k) break
        this.key[i] = this.key[c]
        this.val[i] = this.val[c]
        i = c
      }
      this.key[i] = k
      this.val[i] = v
    }
    return v0
  }
}

function* bakeGen(f: CoastBakeInput, out: { result: CoastBakeResult | null }): Generator<void, void, void> {
  // 準備（汀線までの距離の格子の全体）は区切りながら済ませる。ベイクの時間には数えない
  if (f.prepare) yield* f.prepare()
  const tWall = performance.now()
  // 計算の時間だけを数え、SLICE_MS ごとに区切る（ループの行の終わりで sl.due() を調べる）
  const sl = new Slicer()
  const stages: Record<string, number> = {}
  let stageAt = 0
  const mark = (name: string) => {
    const now = sl.now()
    stages[name] = Math.round((now - stageAt) * 10) / 10
    stageAt = now
  }

  const wl = Math.hypot(WAVE_DIR[0], WAVE_DIR[1])
  const wx = WAVE_DIR[0] / wl
  const wz = WAVE_DIR[1] / wl
  const cDeep = (G * SWASH.T_MEAN) / (2 * Math.PI)

  // ---- 1. heightHi（768²、texel の中心）
  const hiN = COAST.HI_RES
  const hiStep = (2 * COAST.HI_HALF) / hiN
  const hi = new Float32Array(hiN * hiN)
  for (let j = 0; j < hiN; j++) {
    const z = -COAST.HI_HALF + (j + 0.5) * hiStep
    const o = j * hiN
    for (let i = 0; i < hiN; i++) hi[o + i] = f.heightCoast(-COAST.HI_HALF + (i + 0.5) * hiStep, z)
    if (sl.due()) {
      sl.pause()
      yield
      sl.resume()
    }
  }

  mark('heightHi')
  // ---- H（512²）
  const n = COAST.RES
  const nn = n * n
  const step = (2 * COAST.HALF) / n
  const X = (i: number) => -COAST.HALF + (i + 0.5) * step
  const H = new Float32Array(nn)
  const D = new Float32Array(nn) // 解析の shoreParam（礁嶺の帯に使う）
  for (let j = 0; j < n; j++) {
    const z = X(j)
    for (let i = 0; i < n; i++) {
      const x = X(i)
      const inHi = Math.abs(x) < COAST.HI_HALF - hiStep && Math.abs(z) < COAST.HI_HALF - hiStep
      H[j * n + i] = inHi ? sampleHi(hi, hiN, hiStep, x, z) : f.heightCoast(x, z)
      D[j * n + i] = f.shoreParam(x, z)
    }
    if (sl.due()) {
      sl.pause()
      yield
      sl.resume()
    }
  }

  mark('H')
  // ---- 2. 海と陸、EDT、汀線の点
  // 外海（格子の縁）とつながった H ≤ 0 を海にする
  const sea = new Uint8Array(nn)
  {
    const queue = new Int32Array(nn)
    let qh = 0
    let qt = 0
    const add = (c: number) => {
      if (!sea[c] && H[c] <= 0) {
        sea[c] = 1
        queue[qt++] = c
      }
    }
    for (let i = 0; i < n; i++) {
      add(i)
      add((n - 1) * n + i)
      add(i * n)
      add(i * n + n - 1)
    }
    while (qh < qt) {
      const c = queue[qh++]
      const i = c % n
      const j = (c - i) / n
      if (i > 0) add(c - 1)
      if (i < n - 1) add(c + 1)
      if (j > 0) add(c - n)
      if (j < n - 1) add(c + n)
      if ((qh & 4095) === 0 && sl.due()) {
        sl.pause()
        yield
        sl.resume()
      }
    }
  }
  sl.pause()
  yield
  sl.resume()
  const land = new Uint8Array(nn)
  for (let c = 0; c < nn; c++) land[c] = sea[c] ? 0 : 1
  // 境目の画素（4 近傍に反対側がある）
  const border = new Uint8Array(nn)
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const c = j * n + i
      const s = sea[c]
      if ((i > 0 && sea[c - 1] !== s) || (i < n - 1 && sea[c + 1] !== s) || (j > 0 && sea[c - n] !== s) || (j < n - 1 && sea[c + n] !== s)) {
        border[c] = 1
      }
    }
    if (sl.due()) {
      sl.pause()
      yield
      sl.resume()
    }
  }
  // ∇H（中心差分、m/m）
  const gradAt = (c: number): [number, number] => {
    const i = c % n
    const j = (c - i) / n
    const il = i > 0 ? c - 1 : c
    const ir = i < n - 1 ? c + 1 : c
    const jd = j > 0 ? c - n : c
    const ju = j < n - 1 ? c + n : c
    return [(H[ir] - H[il]) / ((ir === c || il === c ? 1 : 2) * step), (H[ju] - H[jd]) / ((ju === c || jd === c ? 1 : 2) * step)]
  }
  // 境目の画素の汀線の点（H/|∇H| の分だけ ∇H に沿って寄せる。0.75 texel で打ち切る）と外向きの法線
  const borderList: number[] = []
  const bpx = new Float32Array(nn)
  const bpz = new Float32Array(nn)
  const bnx = new Float32Array(nn)
  const bnz = new Float32Array(nn)
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const c = j * n + i
      if (!border[c]) continue
      borderList.push(c)
      const [gx, gz] = gradAt(c)
      const g2 = gx * gx + gz * gz
      let sx = 0
      let sz = 0
      if (g2 > 1e-8) {
        const g = Math.sqrt(g2)
        let t = H[c] / g // 汀線までの距離（陸が正）
        const lim = 0.75 * step
        t = t > lim ? lim : t < -lim ? -lim : t
        sx = (-gx / g) * t
        sz = (-gz / g) * t
        bnx[c] = -gx / g
        bnz[c] = -gz / g
      } else {
        bnx[c] = 0
        bnz[c] = -1
      }
      bpx[c] = X(i) + sx
      bpz[c] = X(j) + sz
    }
    if (sl.due()) {
      sl.pause()
      yield
      sl.resume()
    }
  }
  // 陸の画素から最寄りの海の画素、海の画素から最寄りの陸の画素
  const d2Sea = new Float64Array(nn)
  const nearSea = new Int32Array(nn)
  yield* edt2d(sea, n, d2Sea, nearSea, sl)
  const d2Land = new Float64Array(nn)
  const nearLand = new Int32Array(nn)
  yield* edt2d(land, n, d2Land, nearLand, sl)
  // 符号付き距離（画素の中心の間の距離から半画素を引く。2 texel 以内は H/|∇H|）と最寄りの境目の画素
  const sdf = new Float32Array(nn)
  const nearBorder = new Int32Array(nn)
  for (let c = 0; c < nn; c++) {
    let dEdt: number
    if (land[c]) {
      dEdt = (Math.sqrt(d2Sea[c]) - 0.5) * step
      nearBorder[c] = border[c] ? c : nearSea[c]
    } else {
      dEdt = -(Math.sqrt(d2Land[c]) - 0.5) * step
      nearBorder[c] = border[c] ? c : nearLand[c]
    }
    const a = Math.abs(dEdt)
    if (a < 2.5 * step) {
      const [gx, gz] = gradAt(c)
      const g = Math.sqrt(gx * gx + gz * gz)
      let dH = g > 1e-4 ? H[c] / g : dEdt
      // 符号は陸と海の区別に合わせる（潮だまりなど、局所の H の符号と食い違う所）
      if (land[c] ? dH < 0 : dH > 0) dH = dEdt
      dH = Math.max(-3 * step, Math.min(3 * step, dH))
      const w = smooth(1.5 * step, 2.5 * step, a)
      sdf[c] = dH + (dEdt - dH) * w
    } else {
      sdf[c] = dEdt
    }
    if ((c & 4095) === 0 && sl.due()) {
      sl.pause()
      yield
      sl.resume()
    }
  }
  sl.pause()
  yield
  sl.resume()

  mark('edt')
  // ---- 3. Ta（256²、2 m）の fast marching
  const m = n / 2
  const mm = m * m
  const cell = 2 * step
  const Xm = (i: number) => -COAST.HALF + (i + 0.5) * cell
  const T = new Float64Array(mm).fill(Infinity)
  const accepted = new Uint8Array(mm)
  const slow = new Float64Array(mm) // 1/c
  for (let j = 0; j < m; j++) {
    for (let i = 0; i < m; i++) {
      const c0 = 2 * j * n + 2 * i
      const h = -0.25 * (H[c0] + H[c0 + 1] + H[c0 + n] + H[c0 + n + 1])
      const c = Math.min(Math.sqrt(G * Math.max(h, 0.03)), cDeep)
      const k = j * m + i
      slow[k] = 1 / c
      if (c >= cDeep * 0.999) {
        T[k] = (Xm(i) * wx + Xm(j) * wz) / cDeep
        accepted[k] = 1
      }
    }
    if (sl.due()) {
      sl.pause()
      yield
      sl.resume()
    }
  }
  const heap = new MinHeap(1 << 16)
  const solve = (k: number): number => {
    const i = k % m
    const j = (k - i) / m
    const tl = i > 0 && accepted[k - 1] ? T[k - 1] : Infinity
    const tr = i < m - 1 && accepted[k + 1] ? T[k + 1] : Infinity
    const td = j > 0 && accepted[k - m] ? T[k - m] : Infinity
    const tu = j < m - 1 && accepted[k + m] ? T[k + m] : Infinity
    const a = Math.min(tl, tr)
    const b = Math.min(td, tu)
    const fh = cell * slow[k]
    if (!Number.isFinite(a) && !Number.isFinite(b)) return Infinity
    if (!Number.isFinite(a)) return b + fh
    if (!Number.isFinite(b)) return a + fh
    if (Math.abs(a - b) >= fh) return Math.min(a, b) + fh
    return 0.5 * (a + b + Math.sqrt(2 * fh * fh - (a - b) * (a - b)))
  }
  const consider = (k: number) => {
    if (accepted[k]) return
    const t = solve(k)
    if (t < T[k]) {
      T[k] = t
      heap.push(t, k)
    }
  }
  for (let k = 0; k < mm; k++) {
    if ((k & 1023) === 0 && sl.due()) {
      sl.pause()
      yield
      sl.resume()
    }
    if (!accepted[k]) continue
    const i = k % m
    const j = (k - i) / m
    if (i > 0) consider(k - 1)
    if (i < m - 1) consider(k + 1)
    if (j > 0) consider(k - m)
    if (j < m - 1) consider(k + m)
  }
  let pops = 0
  while (heap.size > 0) {
    const k = heap.pop()
    if (accepted[k] || heap.topKey > T[k]) continue
    accepted[k] = 1
    const i = k % m
    const j = (k - i) / m
    if (i > 0) consider(k - 1)
    if (i < m - 1) consider(k + 1)
    if (j > 0) consider(k - m)
    if (j < m - 1) consider(k + m)
    if ((++pops & 255) === 0 && sl.due()) {
      sl.pause()
      yield
      sl.resume()
    }
  }
  // 512² へ双線形で広げる
  const taAt = (x: number, z: number): number => {
    const gx = Math.min(m - 1.0001, Math.max(0, (x + COAST.HALF) / cell - 0.5))
    const gz = Math.min(m - 1.0001, Math.max(0, (z + COAST.HALF) / cell - 0.5))
    const i = Math.floor(gx)
    const j = Math.floor(gz)
    const fx = gx - i
    const fz = gz - j
    const k = j * m + i
    return (T[k] * (1 - fx) + T[k + 1] * fx) * (1 - fz) + (T[k + m] * (1 - fx) + T[k + m + 1] * fx) * fz
  }
  const Ta = new Float32Array(nn)
  let taMin = Infinity
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const v = taAt(X(i), X(j))
      Ta[j * n + i] = v
      if (v < taMin) taMin = v
    }
    if (sl.due()) {
      sl.pause()
      yield
      sl.resume()
    }
  }
  sl.pause()
  yield
  sl.resume()

  mark('fmm')
  // ---- 4・5. Tas と E（境目の画素で求め、汀線に沿ってならし、最寄りの境目の画素から写す）
  const tasB = new Float32Array(nn)
  const eB = new Float32Array(nn)
  for (const c of borderList) {
    tasB[c] = taAt(bpx[c] + 3 * bnx[c], bpz[c] + 3 * bnz[c]) - taMin
    const dot = -(bnx[c] * wx + bnz[c] * wz)
    eB[c] = 0.3 + 0.7 * smooth(-0.6, 0.8, dot)
  }
  sl.pause()
  yield
  sl.resume()
  const tasS = new Float32Array(nn)
  // 境目の画素でだけ求める（下で最寄りの境目の画素から写すので、他の画素の値は使わない。陸の画素の最寄りの
  // 海の画素は、陸の画素へ向かう 4 近傍が陸になるので必ず境目の画素。海の画素も同じ）
  yield* sparseBlur(tasB, borderList, n, 6 / step, tasS, sl)
  sl.pause()
  yield
  sl.resume()
  const eS = new Float32Array(nn)
  yield* sparseBlur(eB, borderList, n, 5 / step, eS, sl)
  sl.pause()
  yield
  sl.resume()
  const shorePoint = new Float32Array(nn * 2)
  const Tas = new Float32Array(nn)
  const Efield = new Float32Array(nn)
  for (let c = 0; c < nn; c++) {
    const b = nearBorder[c]
    Tas[c] = tasS[b]
    Efield[c] = eS[b]
    shorePoint[c * 2] = bpx[b]
    shorePoint[c * 2 + 1] = bpz[b]
    if ((c & 4095) === 0 && sl.due()) {
      sl.pause()
      yield
      sl.resume()
    }
  }
  // 最寄りの画素の写しは画素ごとの段になる（Tas は汀線の中軸の折れ目でも跳ぶ）ので、Tas は σ 1.5 m、
  // E は σ 2 m でならす
  const Esm = new Float32Array(nn)
  yield* normalizedBlur(Efield, n, 2 / step, Esm, sl)
  const TasSm = new Float32Array(nn)
  yield* normalizedBlur(Tas, n, 1.5 / step, TasSm, sl)

  mark('tasE')
  // ---- 6. 上流の礁嶺の水深
  const crestDepth = new Float32Array(nn).fill(Infinity)
  const crestNear = new Uint8Array(nn) // 礁嶺の帯から 50 m 以内（たどる対象）
  const reefD = new Float32Array(nn)
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const c = j * n + i
      const dR = f.reefDistance(Math.atan2(X(j), X(i)))
      reefD[c] = dR
      const e = Math.abs(D[c] + dR)
      if (e < 9.16 && sea[c]) crestDepth[c] = Math.max(0, -H[c])
      if (e < 9.16 + 41 && sea[c]) crestNear[c] = 1
    }
    if (sl.due()) {
      sl.pause()
      yield
      sl.resume()
    }
  }
  const crestOut = new Float32Array(nn)
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const c = j * n + i
      if (!crestNear[c]) continue
      // 波の来る向き = −∇Ta（2 m の中心差分）
      const il = Math.max(0, i - 2)
      const ir = Math.min(n - 1, i + 2)
      const jd = Math.max(0, j - 2)
      const ju = Math.min(n - 1, j + 2)
      let ux = -(Ta[j * n + ir] - Ta[j * n + il])
      let uz = -(Ta[ju * n + i] - Ta[jd * n + i])
      const ul = Math.hypot(ux, uz)
      if (ul < 1e-9) {
        ux = -wx
        uz = -wz
      } else {
        ux /= ul
        uz /= ul
      }
      let best = crestDepth[c]
      let x = X(i)
      let z = X(j)
      for (let s = 1; s <= 40; s++) {
        x += ux * step
        z += uz * step
        const ii = Math.floor((x + COAST.HALF) / step)
        const jj = Math.floor((z + COAST.HALF) / step)
        if (ii < 0 || jj < 0 || ii >= n || jj >= n) break
        const v = crestDepth[jj * n + ii]
        if (v < best) best = v
      }
      crestOut[c] = Number.isFinite(best) ? Math.max(1 / 255, Math.min(1, best / 2)) : 0
    }
    if (sl.due()) {
      sl.pause()
      yield
      sl.resume()
    }
  }

  mark('crest')
  // ---- 7. 海草とサンゴ片・岩
  const seagrass = new Float32Array(nn)
  const rubble = new Float32Array(nn)
  const Hs = new Float32Array(nn)
  yield* normalizedBlur(H, n, 6 / step, Hs, sl)
  for (let j = 0; j < n; j++) {
    const z = X(j)
    for (let i = 0; i < n; i++) {
      const x = X(i)
      const c = j * n + i
      if (!sea[c]) {
        // 岬の岩の足元（陸側の波打ち際）
        const ro = Math.hypot(x - OUTCROP.x, z - OUTCROP.z)
        rubble[c] = H[c] < 1.2 ? (1 - smooth(OUTCROP.r * 0.6, OUTCROP.r, ro)) * 0.8 : 0
        continue
      }
      const d = D[c]
      const dR = reefD[c]
      const h = -H[c]
      // 海草: ラグーン（汀線から 16 m より沖、礁嶺の 12 m 手前まで）の水深 1.2〜2.8 m の斑
      const band = smooth(-16, -22, d) * smooth(-dR + 12, -dR + 20, d)
      const depthOk = smooth(1.2, 1.6, h) * (1 - smooth(2.6, 3.2, h))
      // 斑のノイズは掛ける値が 0 の所では求めない（値は同じ）
      const bd = band * depthOk
      seagrass[c] = bd > 0 ? bd * smooth(0.54, 0.62, 0.5 + 0.5 * fbm2(x / 16 + 11.3, z / 16 - 4.7, 4)) : 0
      // サンゴ片・岩: 礁嶺の帯（礁原の両側）、サンゴの根の周り（周りより盛り上がった所）、岬の足元。
      // 帯の重みが 1e-3 未満の所は 0 にする（ノイズを掛けても 8 bit で 0 になる値。ノイズを求めない）
      const rw = Math.exp(-(((d + dR) / 16) ** 2))
      const reef = rw < 1e-3 ? 0 : rw * (0.55 + 0.45 * (0.5 + 0.5 * fbm2(x / 9 - 3.1, z / 9 + 8.2, 3)))
      const relief = d < -16 ? smooth(0.15, 0.5, H[c] - Hs[c]) : 0
      const ro = Math.hypot(x - OUTCROP.x, z - OUTCROP.z)
      const rock = (1 - smooth(OUTCROP.r * 0.7, OUTCROP.r * 1.2, ro)) * 0.9
      rubble[c] = Math.max(reef, relief, rock)
    }
    if (sl.due()) {
      sl.pause()
      yield
      sl.resume()
    }
  }

  mark('seagrassRubble')
  // ---- 詰める
  const a = new Float32Array(nn * 4)
  const b = new Uint8Array(nn * 4)
  const u8 = (v: number) => Math.max(0, Math.min(255, Math.round(v * 255)))
  for (let c = 0; c < nn; c++) {
    const k = c * 4
    a[k] = H[c]
    a[k + 1] = sdf[c]
    a[k + 2] = Ta[c] - taMin
    a[k + 3] = TasSm[c]
    b[k] = u8(Esm[c])
    b[k + 1] = u8(seagrass[c])
    b[k + 2] = u8(rubble[c])
    b[k + 3] = crestOut[c] > 0 ? Math.max(1, u8(crestOut[c])) : 0
    if ((c & 4095) === 0 && sl.due()) {
      sl.pause()
      yield
      sl.resume()
    }
  }
  const hiHalf = new Uint16Array(hiN * hiN)
  for (let i = 0; i < hi.length; i++) {
    hiHalf[i] = DataUtils.toHalfFloat(hi[i])
    if ((i & 4095) === 0 && sl.due()) {
      sl.pause()
      yield
      sl.resume()
    }
  }

  mark('pack')
  out.result = {
    stages,
    coastA: a,
    coastB: b,
    heightHi: hi,
    shorePoint,
    textures: {
      coastA: texture(a, n, RGBAFormat, FloatType, NearestFilter),
      coastB: texture(b, n, RGBAFormat, UnsignedByteType, LinearFilter),
      heightHi: texture(hiHalf, hiN, RedFormat, HalfFloatType, LinearFilter),
    },
    bakeMs: sl.now(),
    wallMs: performance.now() - tWall,
  }
}

function smooth(e0: number, e1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)))
  return t * t * (3 - 2 * t)
}

function sampleHi(hi: Float32Array, n: number, step: number, x: number, z: number): number {
  const gx = (x + COAST.HI_HALF) / step - 0.5
  const gz = (z + COAST.HI_HALF) / step - 0.5
  const i = Math.max(0, Math.min(n - 2, Math.floor(gx)))
  const j = Math.max(0, Math.min(n - 2, Math.floor(gz)))
  const fx = gx - i
  const fz = gz - j
  const k = j * n + i
  return (hi[k] * (1 - fx) + hi[k + 1] * fx) * (1 - fz) + (hi[k + n] * (1 - fx) + hi[k + n + 1] * fx) * fz
}

/** 海岸の場を焼く（キューで分けて進める） */
export function bakeCoast(f: CoastBakeInput): Promise<CoastBakeResult> {
  const out: { result: CoastBakeResult | null } = { result: null }
  return enqueue('coastBake', bakeGen(f, out)).then(() => {
    if (!out.result) throw new Error('coastBake finished without a result')
    return out.result
  })
}
