/**
 * 地面のマスク（Spec §5.D）。RGBA8、±96 m、0.25 m/texel（768²、uHiXf の範囲）。
 * R = 腐植と落ち葉（樹冠・低木の下）、G = 風下の砂の尾（lee）、B = 空の見え方（skyVis = 1 − 0.6·被覆）、A = 1。
 *
 * - 焼き込みは bakeGroundMask（jobs で区切る。high・low とも約 40 ms）。入力は配置の一覧だけを受け取り、
 *   配置のモジュール（layout/*）は読まない（uniforms.ts がこのファイルを読むので、場や配置への import は循環する）。
 *   配置を集めて焼き、GLOBAL_UNIFORMS.uGroundMask に入れるのは Terrain の材質（Terrain/sand/groundMaskUse.ts）。
 * - texel (i, j) の中心は x = −96 + (i + 0.5)·0.25、z = −96 + (j + 0.5)·0.25。データの行 j が v = j/768（flipY false）。
 * - 樹冠: 半径 r の円を 2 m ぼかす（縁は 0.8 m のノイズで揺らす）。被覆 0.75（葉の間から空が見える）。
 *   低木: 半径 r + 0.5 m、高さ 1.2 m 以上で被覆 1。腐植は樹冠の内側 0.75、低木の下 1。
 * - 風下の尾: 物の中心から風下（WIND_DIR）へ長さ r + 6·min(h, 0.6)、根元の幅 1.2·r の涙形。値は根元 1 → 先端 0。
 */
import {
  ClampToEdgeWrapping,
  DataTexture,
  LinearFilter,
  LinearMipmapLinearFilter,
  NoColorSpace,
  RGBAFormat,
  UnsignedByteType,
} from 'three'
import { COAST, WIND_DIR } from './constants'
import { enqueue } from './jobs'
import { vnoise2 } from './noise'

function makeDefault(): DataTexture {
  const t = new DataTexture(new Uint8Array([0, 0, 255, 255]), 1, 1, RGBAFormat, UnsignedByteType)
  t.colorSpace = NoColorSpace
  t.magFilter = LinearFilter
  t.minFilter = LinearFilter
  t.flipY = false
  t.needsUpdate = true
  return t
}

/** 既定値 (0, 0, 1, 1) の 1×1。GLOBAL_UNIFORMS.uGroundMask の初期値 */
export const DEFAULT_GROUND_MASK: DataTexture = makeDefault()

export interface GroundDisc {
  x: number
  z: number
  /** 水平の半径（m） */
  r: number
  /** 地面からの高さ（m） */
  h: number
}

export interface GroundMaskSources {
  /** ヤシの樹冠（x, z は樹冠の中心の真下） */
  crowns: readonly GroundDisc[]
  /** 低木（腐植と空の見え方） */
  shrubs: readonly GroundDisc[]
  /** 風下の砂の尾を作る物（小物・植物・ヤシの根元・岩） */
  obstacles: readonly GroundDisc[]
}

const N = COAST.HI_RES
const HALF = COAST.HI_HALF
const STEP = (2 * HALF) / N

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v
}
function smooth(e0: number, e1: number, x: number): number {
  const t = clamp01((x - e0) / (e1 - e0))
  return t * t * (3 - 2 * t)
}

/** 円の外接の texel の範囲（両端を含む） */
function range(c: number, ext: number): [number, number] {
  const a = Math.max(0, Math.floor((c - ext + HALF) / STEP - 0.5))
  const b = Math.min(N - 1, Math.ceil((c + ext + HALF) / STEP - 0.5))
  return [a, b]
}

/**
 * 地面のマスクを焼く。返したテクスチャは呼び出し側が GLOBAL_UNIFORMS.uGroundMask に入れ、使い終わったら dispose する。
 * source は配置の一覧か、それを返す関数（最初の区切りで呼ぶ）。aborted() が true を返したら途中で止める
 * （そのときは null で resolve する）。
 */
export function bakeGroundMask(
  source: GroundMaskSources | (() => GroundMaskSources),
  aborted: () => boolean = () => false,
): Promise<DataTexture | null> {
  const humus = new Float32Array(N * N)
  const lee = new Float32Array(N * N)
  const open = new Float32Array(N * N).fill(1)
  const out: { tex: DataTexture | null } = { tex: null }
  const wl = Math.hypot(WIND_DIR[0], WIND_DIR[1])
  const wx = WIND_DIR[0] / wl
  const wz = WIND_DIR[1] / wl

  const gen = function* (): Generator<void, void, void> {
    // 配置を集めるのも区切りの 1 つとして行う（植物・小物の配置の計算が重いことがある）
    const src = typeof source === 'function' ? source() : source
    yield
    if (aborted()) return
    let n = 0
    // 樹冠
    for (const c of src.crowns) {
      const ext = c.r + 2.8
      const [i0, i1] = range(c.x, ext)
      const [j0, j1] = range(c.z, ext)
      for (let j = j0; j <= j1; j++) {
        const z = -HALF + (j + 0.5) * STEP
        for (let i = i0; i <= i1; i++) {
          const x = -HALF + (i + 0.5) * STEP
          const dist = Math.hypot(x - c.x, z - c.z)
          const rr = c.r + 0.8 * (2 * vnoise2(x * 0.45 + 3.1, z * 0.45 + 7.3) - 1)
          const cov = smooth(rr + 2, rr - 2, dist) * 0.75
          const k = j * N + i
          open[k] *= 1 - cov
          const h = smooth(rr + 0.5, rr - 1.5, dist) * (0.55 + 0.45 * vnoise2(x * 0.9 + 11.0, z * 0.9 + 5.0)) * 0.8
          if (h > humus[k]) humus[k] = h
        }
      }
      if (++n % 8 === 0) {
        yield
        if (aborted()) return
      }
    }
    // 低木
    for (const s of src.shrubs) {
      const ext = s.r + 1.2
      const [i0, i1] = range(s.x, ext)
      const [j0, j1] = range(s.z, ext)
      const tall = clamp01(s.h / 1.2)
      for (let j = j0; j <= j1; j++) {
        const z = -HALF + (j + 0.5) * STEP
        for (let i = i0; i <= i1; i++) {
          const x = -HALF + (i + 0.5) * STEP
          const dist = Math.hypot(x - s.x, z - s.z)
          const k = j * N + i
          open[k] *= 1 - smooth(s.r + 0.5, s.r - 0.5, dist) * tall
          const h = smooth(s.r + 0.8, s.r - 0.2, dist)
          if (h > humus[k]) humus[k] = h
        }
      }
      if (++n % 32 === 0) {
        yield
        if (aborted()) return
      }
    }
    // 風下の尾
    for (const o of src.obstacles) {
      const L = o.r + 6 * Math.min(o.h, 0.6)
      const hw = 0.6 * o.r
      if (o.h < 0.04 || hw < 0.03) continue
      const cx = o.x + wx * L * 0.5
      const cz = o.z + wz * L * 0.5
      const ext = L * 0.5 + hw + 0.3
      const [i0, i1] = range(cx, ext)
      const [j0, j1] = range(cz, ext)
      for (let j = j0; j <= j1; j++) {
        const z = -HALF + (j + 0.5) * STEP
        for (let i = i0; i <= i1; i++) {
          const x = -HALF + (i + 0.5) * STEP
          const px = x - o.x
          const pz = z - o.z
          const a = px * wx + pz * wz
          if (a < 0 || a > L) continue
          const b = Math.abs(-px * wz + pz * wx)
          const t = a / L
          const w = hw * Math.sqrt(1 - t) + 0.5 * STEP
          const v = (1 - smooth(0.55 * w, w, b)) * Math.pow(1 - t, 0.7)
          const k = j * N + i
          if (v > lee[k]) lee[k] = v
        }
      }
      if (++n % 32 === 0) {
        yield
        if (aborted()) return
      }
    }
    // RGBA8 に詰める
    const data = new Uint8Array(N * N * 4)
    for (let j = 0; j < N; j++) {
      for (let i = 0; i < N; i++) {
        const k = j * N + i
        const p = k * 4
        data[p] = Math.round(clamp01(humus[k]) * 255)
        data[p + 1] = Math.round(clamp01(lee[k]) * 255)
        data[p + 2] = Math.round((1 - 0.6 * (1 - open[k])) * 255)
        data[p + 3] = 255
      }
      if (j % 128 === 127) {
        yield
        if (aborted()) return
      }
    }
    const t = new DataTexture(data, N, N, RGBAFormat, UnsignedByteType)
    t.name = 'groundMask'
    t.colorSpace = NoColorSpace
    t.wrapS = ClampToEdgeWrapping
    t.wrapT = ClampToEdgeWrapping
    t.magFilter = LinearFilter
    t.minFilter = LinearMipmapLinearFilter
    t.generateMipmaps = true
    t.flipY = false
    t.unpackAlignment = 4
    t.needsUpdate = true
    out.tex = t
  }
  return enqueue('groundMask', gen()).then(() => (aborted() ? (out.tex?.dispose(), null) : out.tex))
}
