/**
 * 海の細部のテクスチャ（Spec §5.C）。起動時に CPU で作る（jobs のキューで区切って進める。Worker は使わない）。
 *
 * - 傾きの表（slope）: 256² の RGBA8、繰り返し。風の向きのまわりに広がる 56 本の整数の波数の正弦の和の傾き。
 *   R・G = 平均の傾き（0.5 + s/(2·SLOPE_MAX)）、B・A = √E[s²]/SLOPE_MAX（軸ごと）。ミップは CPU で s と s² を平均して作る
 *   （LEAN: 分散 = E[s²] − E[s]² が遠くで粗さになる）。rms の傾き（両軸の和）は SLOPE_RMS。
 * - 水の細部（uWaterDetail）: 256² の RGBA8、繰り返し、ミップあり。
 *   R = 泡のレース（大きさのそろわない穴のあいだの泡の壁。穴の中心 0 → 縁 0.5 → 壁の芯 1）。
 *   G = 泡の粒（小さな明るい点）。B = コースティクス（正弦の和の水面を通した光子を落として数えた明るさ / 平均 / 3）。
 *   A = 滑らかな fbm（泡のドメインワープ・斑）。
 *
 * テクスチャはモジュールに 1 つ（CPU の画素は残し、アンマウントでは GPU の資源だけを返す）。
 */
import {
  DataTexture,
  LinearFilter,
  LinearMipmapLinearFilter,
  NoColorSpace,
  RepeatWrapping,
  RGBAFormat,
  UnsignedByteType,
} from 'three'
import { SEED, WIND_DIR } from '../constants'
import { enqueue } from '../jobs'
import { stream, type Rng } from '../rng'

export const SLOPE_SIZE = 256
export const DETAIL_SIZE = 256
/** 傾きの表の符号化の範囲（±） */
export const SLOPE_MAX = 0.6
/** 傾きの表の rms（両軸の和の平方根） */
export const SLOPE_RMS = 0.16

export interface OceanTextures {
  slope: DataTexture
  detail: DataTexture
  /** 生成にかかった時間（ms） */
  ms: number
}

const TAU = Math.PI * 2

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v
}

function u8(v: number): number {
  return Math.round(clamp01(v) * 255)
}

// ---------------------------------------------------------------- 傾きの表

interface SineWave {
  m: number
  q: number
  a: number
  ph: number
}

function slopeWaves(r: Rng): SineWave[] {
  const wa = Math.atan2(WIND_DIR[1], WIND_DIR[0])
  const out: SineWave[] = []
  for (let n = 0; n < 56; n++) {
    const kmag = 3 + Math.pow(r(), 1.6) * 26
    const ang = wa + (r() - 0.5) * 2.2
    const m = Math.round(Math.cos(ang) * kmag)
    const q = Math.round(Math.sin(ang) * kmag)
    if (m === 0 && q === 0) continue
    const kk = Math.hypot(m, q)
    out.push({ m, q, a: 1 / (kk * kk), ph: r() * TAU })
  }
  // rms の傾きを SLOPE_RMS にそろえる
  let ss = 0
  for (const w of out) ss += 0.5 * (TAU * w.a) ** 2 * (w.m * w.m + w.q * w.q)
  const sc = SLOPE_RMS / Math.sqrt(ss)
  for (const w of out) w.a *= sc
  return out
}

function* buildSlope(out: { tex: DataTexture | null }): Generator<void, void, void> {
  const S = SLOPE_SIZE
  const waves = slopeWaves(stream(SEED, 'ocean/slope'))
  const sx = new Float32Array(S * S)
  const sz = new Float32Array(S * S)
  // 行ごとに cos(2π(m·u + q·v) + ph) を和で求める（列の cos・sin を前もって作り、加法定理で回す）
  const cu = new Float32Array(waves.length * S)
  const su = new Float32Array(waves.length * S)
  for (let w = 0; w < waves.length; w++) {
    for (let i = 0; i < S; i++) {
      const a = (TAU * waves[w].m * i) / S
      cu[w * S + i] = Math.cos(a)
      su[w * S + i] = Math.sin(a)
    }
  }
  for (let j = 0; j < S; j++) {
    for (let w = 0; w < waves.length; w++) {
      const wv = waves[w]
      const b = (TAU * wv.q * j) / S + wv.ph
      const cb = Math.cos(b)
      const sb = Math.sin(b)
      const amp = TAU * wv.a
      for (let i = 0; i < S; i++) {
        // cos(a + b) = cos a cos b − sin a sin b（高さ a·sin の傾き = 2π·a·cos·(m, q)）
        const c = (cu[w * S + i] * cb - su[w * S + i] * sb) * amp
        sx[j * S + i] += c * wv.m
        sz[j * S + i] += c * wv.q
      }
    }
    if ((j & 15) === 15) yield
  }
  // ミップ: s と s² を平均する
  const levels: { data: Uint8Array; width: number; height: number }[] = []
  let mx = sx
  let mz = sz
  let mxx = new Float32Array(S * S)
  let mzz = new Float32Array(S * S)
  for (let p = 0; p < S * S; p++) {
    mxx[p] = sx[p] * sx[p]
    mzz[p] = sz[p] * sz[p]
  }
  let n = S
  for (;;) {
    const data = new Uint8Array(n * n * 4)
    for (let p = 0; p < n * n; p++) {
      data[p * 4] = u8(0.5 + mx[p] / (2 * SLOPE_MAX))
      data[p * 4 + 1] = u8(0.5 + mz[p] / (2 * SLOPE_MAX))
      data[p * 4 + 2] = u8(Math.sqrt(mxx[p]) / SLOPE_MAX)
      data[p * 4 + 3] = u8(Math.sqrt(mzz[p]) / SLOPE_MAX)
    }
    levels.push({ data, width: n, height: n })
    if (n === 1) break
    const h = n >> 1
    const nx = new Float32Array(h * h)
    const nz = new Float32Array(h * h)
    const nxx = new Float32Array(h * h)
    const nzz = new Float32Array(h * h)
    for (let j = 0; j < h; j++) {
      for (let i = 0; i < h; i++) {
        const a = 2 * j * n + 2 * i
        const idx = [a, a + 1, a + n, a + n + 1]
        let s0 = 0
        let s1 = 0
        let s2 = 0
        let s3 = 0
        for (const k of idx) {
          s0 += mx[k]
          s1 += mz[k]
          s2 += mxx[k]
          s3 += mzz[k]
        }
        const o = j * h + i
        nx[o] = s0 / 4
        nz[o] = s1 / 4
        nxx[o] = s2 / 4
        nzz[o] = s3 / 4
      }
    }
    mx = nx
    mz = nz
    mxx = nxx
    mzz = nzz
    n = h
    yield
  }
  const tex = new DataTexture(levels[0].data, S, S, RGBAFormat, UnsignedByteType)
  tex.mipmaps = levels
  tex.generateMipmaps = false
  tex.wrapS = RepeatWrapping
  tex.wrapT = RepeatWrapping
  tex.minFilter = LinearMipmapLinearFilter
  tex.magFilter = LinearFilter
  tex.colorSpace = NoColorSpace
  tex.flipY = false
  tex.anisotropy = 4
  tex.name = 'ocean/slope'
  tex.needsUpdate = true
  out.tex = tex
}

// ---------------------------------------------------------------- 水の細部

/** 繰り返しの値ノイズ（格子 f 個 / 周期） */
function makeTileNoise(r: Rng, f: number): (u: number, v: number) => number {
  const lat = new Float32Array(f * f)
  for (let i = 0; i < f * f; i++) lat[i] = r()
  return (u: number, v: number) => {
    const x = u * f
    const y = v * f
    const ix = Math.floor(x)
    const iy = Math.floor(y)
    const fx = x - ix
    const fy = y - iy
    const L = (a: number, b: number) => lat[(((b % f) + f) % f) * f + (((a % f) + f) % f)]
    const sx = fx * fx * (3 - 2 * fx)
    const sy = fy * fy * (3 - 2 * fy)
    return (L(ix, iy) * (1 - sx) + L(ix + 1, iy) * sx) * (1 - sy) + (L(ix, iy + 1) * (1 - sx) + L(ix + 1, iy + 1) * sx) * sy
  }
}

interface Hole {
  x: number
  y: number
  r: number
}

/** 泡のレース: 大きさのそろわない穴（小さい穴ほど多い）を、少し重なりを許して詰める */
function* buildLace(r: Rng, out: Float32Array, warpA: (u: number, v: number) => number, warpB: (u: number, v: number) => number): Generator<void, void, void> {
  const S = DETAIL_SIZE
  const holes: Hole[] = []
  const CELL = 24
  const NC = Math.ceil(S / CELL)
  const grid: number[][] = Array.from({ length: NC * NC }, () => [])
  const wrapD = (d: number) => (d > S / 2 ? d - S : d < -S / 2 ? d + S : d)
  const fits = (x: number, y: number, rad: number): boolean => {
    const ci = Math.floor(x / CELL)
    const cj = Math.floor(y / CELL)
    const span = Math.ceil((rad + 20) / CELL)
    for (let dj = -span; dj <= span; dj++) {
      for (let di = -span; di <= span; di++) {
        const cell = grid[(((cj + dj) % NC) + NC) % NC * NC + ((((ci + di) % NC) + NC) % NC)]
        for (const h of cell) {
          const o = holes[h]
          const d = Math.hypot(wrapD(x - o.x), wrapD(y - o.y))
          // 壁の厚さ 1.2〜2.5 texel。小さい方の半径の 25 % までの重なりを許す（形がいびつになる）
          const gap = d - rad - o.r
          if (gap < -0.25 * Math.min(rad, o.r) || (gap >= -0.25 * Math.min(rad, o.r) && gap < 1.2 && r() < 0.7)) return false
        }
      }
    }
    return true
  }
  // 大きい穴から順に（対数一様に近い半径の分布）
  const radii: number[] = []
  for (let i = 0; i < 26; i++) radii.push(12 + r() * 9)
  for (let i = 0; i < 120; i++) radii.push(5 + r() * 7)
  for (let i = 0; i < 520; i++) radii.push(2.2 + r() * 2.8)
  for (let i = 0; i < 1500; i++) radii.push(1.0 + r() * 1.2)
  for (let n = 0; n < radii.length; n++) {
    const rad = radii[n]
    for (let tries = 0; tries < 24; tries++) {
      const x = r() * S
      const y = r() * S
      if (!fits(x, y, rad)) continue
      const id = holes.length
      holes.push({ x, y, r: rad })
      grid[Math.floor(y / CELL) * NC + Math.floor(x / CELL)].push(id)
      break
    }
    if ((n & 127) === 127) yield
  }
  // 各画素: 歪めた座標で最寄りの穴の縁までの符号付き距離
  const WALL = 3.0
  for (let j = 0; j < S; j++) {
    for (let i = 0; i < S; i++) {
      const u = (i + 0.5) / S
      const v = (j + 0.5) / S
      const px = i + 0.5 + (warpA(u, v) - 0.5) * 5.0
      const py = j + 0.5 + (warpB(u, v) - 0.5) * 5.0
      const ci = Math.floor((((px % S) + S) % S) / CELL)
      const cj = Math.floor((((py % S) + S) % S) / CELL)
      let best = 1e9
      let bestR = 1
      for (let dj = -1; dj <= 1; dj++) {
        for (let di = -1; di <= 1; di++) {
          const cell = grid[(((cj + dj) % NC) + NC) % NC * NC + ((((ci + di) % NC) + NC) % NC)]
          for (const h of cell) {
            const o = holes[h]
            const d = Math.hypot(wrapD(px - o.x), wrapD(py - o.y)) - o.r
            if (d < best) {
              best = d
              bestR = o.r
            }
          }
        }
      }
      // 大きい穴（半径 20 texel 超）は 1 つ先のセルにはみ出すことがあるので、外の距離は WALL で頭打ちにする
      const n = best < 0 ? 0.5 * (1 + best / bestR) : 0.5 + 0.5 * Math.min(best / WALL, 1)
      out[j * S + i] = clamp01(n)
    }
    if ((j & 15) === 15) yield
  }
}

/** 泡の粒: 小さな明るい点（縁が少し暗い） */
function buildBubbles(r: Rng, out: Float32Array): void {
  const S = DETAIL_SIZE
  for (let n = 0; n < 1800; n++) {
    const bx = r() * S
    const by = r() * S
    const br = 0.6 + Math.pow(r(), 2) * 2.2
    const x0 = Math.floor(bx - br - 1)
    const y0 = Math.floor(by - br - 1)
    for (let y = y0; y <= by + br + 1; y++) {
      for (let x = x0; x <= bx + br + 1; x++) {
        const d = Math.hypot(x + 0.5 - bx, y + 0.5 - by) / br
        if (d >= 1.15) continue
        const v = d < 1 ? 1 - d * d : 0
        const p = ((((y % S) + S) % S) * S) + (((x % S) + S) % S)
        out[p] = Math.max(out[p], v)
      }
    }
  }
}

/** コースティクス: 繰り返しの正弦の和の水面を通した光子を、深さ 0.9（周期単位）の底に落として数える */
function* buildCaustics(r: Rng, out: Float32Array): Generator<void, void, void> {
  const S = DETAIL_SIZE
  const waves: SineWave[] = []
  for (let n = 0; n < 24; n++) {
    const ang = r() * TAU
    const kmag = 2 + r() * 6
    waves.push({ m: Math.round(Math.cos(ang) * kmag), q: Math.round(Math.sin(ang) * kmag), a: 0.012 / (1 + kmag * 0.3), ph: r() * TAU })
  }
  const acc = new Float32Array(S * S)
  const M = 2 * S
  const k = 0.9 * (1 - 1 / 1.333)
  for (let j = 0; j < M; j++) {
    const v = j / M
    for (let i = 0; i < M; i++) {
      const u = i / M
      let sx = 0
      let sz = 0
      for (const w of waves) {
        const c = Math.cos(TAU * (w.m * u + w.q * v) + w.ph) * TAU * w.a
        sx += c * w.m
        sz += c * w.q
      }
      const px = (u - k * sx) * S
      const pz = (v - k * sz) * S
      const ix = Math.floor(px)
      const iz = Math.floor(pz)
      const fx = px - ix
      const fz = pz - iz
      const add = (x: number, z: number, wgt: number) => {
        acc[(((z % S) + S) % S) * S + (((x % S) + S) % S)] += wgt
      }
      add(ix, iz, (1 - fx) * (1 - fz))
      add(ix + 1, iz, fx * (1 - fz))
      add(ix, iz + 1, (1 - fx) * fz)
      add(ix + 1, iz + 1, fx * fz)
    }
    if ((j & 15) === 15) yield
  }
  const mean = (M * M) / (S * S)
  for (let p = 0; p < S * S; p++) out[p] = Math.pow(Math.min(acc[p] / mean / 3.0, 1), 0.9)
}

function* buildDetail(out: { tex: DataTexture | null }): Generator<void, void, void> {
  const S = DETAIL_SIZE
  const r = stream(SEED, 'ocean/detail')
  const n4 = makeTileNoise(r, 4)
  const n8 = makeTileNoise(r, 8)
  const n16 = makeTileNoise(r, 16)
  const n32 = makeTileNoise(r, 32)
  const fbm = (u: number, v: number) => 0.45 * n4(u, v) + 0.28 * n8(u, v) + 0.17 * n16(u, v) + 0.1 * n32(u, v)
  const w1 = makeTileNoise(r, 16)
  const w2 = makeTileNoise(r, 16)
  const lace = new Float32Array(S * S)
  yield* buildLace(stream(SEED, 'ocean/lace'), lace, w1, w2)
  const bub = new Float32Array(S * S)
  buildBubbles(stream(SEED, 'ocean/bubbles'), bub)
  yield
  const caus = new Float32Array(S * S)
  yield* buildCaustics(stream(SEED, 'ocean/caustics'), caus)
  const data = new Uint8Array(S * S * 4)
  for (let j = 0; j < S; j++) {
    for (let i = 0; i < S; i++) {
      const p = j * S + i
      const u = (i + 0.5) / S
      const v = (j + 0.5) / S
      const f = fbm(u, v)
      // 斑: 泡の消え方が場所でそろわないよう、レースを低い周波数で少し上下させる
      data[p * 4] = u8(lace[p] * (0.82 + 0.3 * n8(u + 0.37, v + 0.71)))
      data[p * 4 + 1] = u8(bub[p])
      data[p * 4 + 2] = u8(caus[p])
      data[p * 4 + 3] = u8((f - 0.5) * 1.6 + 0.5)
    }
  }
  const tex = new DataTexture(data, S, S, RGBAFormat, UnsignedByteType)
  tex.generateMipmaps = true
  tex.wrapS = RepeatWrapping
  tex.wrapT = RepeatWrapping
  tex.minFilter = LinearMipmapLinearFilter
  tex.magFilter = LinearFilter
  tex.colorSpace = NoColorSpace
  tex.flipY = false
  tex.anisotropy = 4
  tex.name = 'ocean/detail'
  tex.needsUpdate = true
  out.tex = tex
}

let promise: Promise<OceanTextures> | null = null
let value: OceanTextures | null = null

/** 海のテクスチャを作り（2 回目以降は同じ Promise）、終わったら返す */
export function loadOceanTextures(): Promise<OceanTextures> {
  if (!promise) {
    const t0 = performance.now()
    const slope: { tex: DataTexture | null } = { tex: null }
    const detail: { tex: DataTexture | null } = { tex: null }
    promise = Promise.all([enqueue('ocean/slope', buildSlope(slope)), enqueue('ocean/detail', buildDetail(detail))]).then(() => {
      if (!slope.tex || !detail.tex) throw new Error('ocean textures were not built')
      value = { slope: slope.tex, detail: detail.tex, ms: performance.now() - t0 }
      return value
    })
  }
  return promise
}

/** 作り終えていればテクスチャ、まだなら null */
export function getOceanTextures(): OceanTextures | null {
  return value
}

/** GPU の資源だけを返す（CPU の画素は残り、次に使われたら three が送り直す） */
export function releaseOceanTextures(): void {
  if (!value) return
  value.slope.dispose()
  value.detail.dispose()
}

/** アニソトロピーを端末の上限に合わせる（既定 4） */
export function setOceanAnisotropy(max: number): void {
  if (!value) return
  const a = Math.max(1, Math.min(8, max))
  value.slope.anisotropy = a
  value.detail.anisotropy = Math.min(a, 4)
}
