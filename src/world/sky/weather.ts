/**
 * 天気のテクスチャと CPU の写し（Spec §4.2・§5.B の 5・7）。B が持つ。
 *
 * - 256² の RGBA8。座標は風に合わせる（u = 風下、v = 横）。u は風下へ CLOUD.STREET_STRETCH 倍に伸ばし、雲の列を作る。
 *   R = 30 km 規模の Perlin fBm（被覆の低周波の揺らぎ）、G = Worley のセル（雲の塊、2.5 km と 1.25 km）、
 *   B = 島の太陽側の帯（1 = そのまま、0 = 雲を作らない）、A = 未使用（255）。
 * - 雲の層を通る太陽の光線の帯（島から太陽の方へ 0.4〜1.5 km）は風の向きとほぼ平行（7°）なので、テクスチャの
 *   v が一定の 3 行（雲の影を引く 1000 m で v ≈ −135〜−25 m、焼いた帯の芯は −176〜+59 m）になる。帯は 1 周の約 90 % で
 *   被覆を 0 にし、残りに 1 列ずつの「開いた所」（風下の幅 約 290 m ≒ 20〜60 s）を置く。開いた所は、帯を除いた被覆が
 *   大きい列から選び、プレビューの各視点の時刻（t ≈ 0〜2600 s）には島に影がかからない列を避ける。
 * - 天気のテクスチャ（と雲の形）は風で一緒に流れるので、雲が帯の境で現れたり消えたりしない（決まった場所の穴にならない）。
 * - sunCloudAt は GLSL の islCloudShadow と同じ式を、同じバイト列の双線形で計算する。
 */
import { DataTexture, LinearFilter, NoColorSpace, RepeatWrapping, RGBAFormat, UnsignedByteType, Vector2 } from 'three'
import { scrollOf } from '../clock'
import { CLOUD, CLOUD_WIND, SEED } from '../constants'
import { stream } from '../rng'
import { GLOBAL_UNIFORMS } from '../uniforms'

/** テクスチャの解像度 */
export const WEATHER_RES = 256
/** テクスチャの 1 周の横幅（m）。風下は × STREET_STRETCH */
export const WEATHER_TILE_M = 30000
/** 形のノイズ（3D）の繰り返し（m） */
export const SHAPE_TILE_M = 1400
/** 形のノイズの移流の折り返し（m）。細部は ×2.5 で引くので、2 周（2800 m）で折り返すと細部も整数周期で繋がる */
export const SHAPE_WRAP_M = 2 * SHAPE_TILE_M
/** 形の変化の速さ（テクスチャ座標/s）と折り返し（細部 ×2.5 でも整数になる 24） */
export const EVOLVE_RATE = 4e-4
export const EVOLVE_WRAP = 24
/** 被覆の基準（uCloudCoverage）。N13（V11 の上半球の雲の画素 20〜35 %）に合わせる */
export const CLOUD_COVERAGE_VALUE = 0.3
/** 雲の影の濃さ（直接光の残り） */
export const CLOUD_SHADOW_MIN = 0.25
/**
 * 雲の影の被覆の閾値（smoothstep の両端）。雲の形ができる被覆（約 0.2〜0.3）に合わせ、影を見える雲の下に落とす。
 * 帯の切れ目では影の縁が 40〜60 m でぼける。
 */
export const CLOUD_SHADOW_COV: readonly [number, number] = [0.18, 0.32]

const WIND_SPEED_C = Math.hypot(CLOUD_WIND[0], CLOUD_WIND[1])
const WD: [number, number] = [CLOUD_WIND[0] / WIND_SPEED_C, CLOUD_WIND[1] / WIND_SPEED_C]
/** 横の向き（風下を左へ 90° 回した向き。GLSL の vec2(-W.y, W.x)） */
const PERP: [number, number] = [-WD[1], WD[0]]
/** 雲の風下の 1 周（m） */
export const WEATHER_CYCLE_M = WEATHER_TILE_M * CLOUD.STREET_STRETCH
/** 雲が 1 周する時間（s） */
export const WEATHER_CYCLE_S = WEATHER_CYCLE_M / WIND_SPEED_C

/**
 * 天気の座標と被覆（GLSL）。uWeather・uCloudOffset・uCloudCoverage を使う。頂点でも断片でも呼べる
 * （LOD 0 を明示して引く。テクスチャはミップを持たない）。
 */
export const WEATHER_GLSL = /* glsl */ `
float islRemap(float v, float a, float b, float c, float d){ return c + (v - a) / (b - a) * (d - c); }
vec2 islWeatherUV(vec2 xz){
  vec2 w = vec2(dot(xz, CLOUD_WIND_DIR), dot(xz, vec2(-CLOUD_WIND_DIR.y, CLOUD_WIND_DIR.x)));
  return vec2(w.x / CLOUD_STREET_STRETCH, w.y) / ${WEATHER_TILE_M.toFixed(1)} + uCloudOffset;
}
float islCoverageAt(vec2 xz){
  vec4 w = textureLod(uWeather, islWeatherUV(xz), 0.0);
  float v = w.g * 0.85 + (w.r - 0.5) * 0.9;
  return clamp(islRemap(v, 1.0 - uCloudCoverage, 1.0, 0.0, 1.0), 0.0, 1.0) * w.b;
}
`

// ---------------------------------------------------------------------------
// 生成（CPU、決定的）
// ---------------------------------------------------------------------------

function hashU32(x: number, y: number, z: number, seed: number): number {
  let h = Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1) ^ Math.imul(z | 0, 0x9e3779b1) ^ Math.imul(seed | 0, 0x85ebca6b)
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d)
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39)
  h ^= h >>> 15
  return h >>> 0
}
const mod = (a: number, n: number) => ((a % n) + n) % n
const fade = (t: number) => t * t * t * (t * (t * 6 - 15) + 10)
const lerp = (a: number, b: number, t: number) => a + (b - a) * t
const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v)
const G2: ReadonlyArray<readonly [number, number]> = [
  [1, 1], [-1, 1], [1, -1], [-1, -1], [1, 0], [-1, 0], [0, 1], [0, -1],
]

/** 周期 per の 2D 勾配ノイズ（約 −1..1） */
function perlin2(x: number, y: number, per: number, seed: number): number {
  const xi = Math.floor(x)
  const yi = Math.floor(y)
  const xf = x - xi
  const yf = y - yi
  const u = fade(xf)
  const v = fade(yf)
  const g = (dx: number, dy: number) => {
    const gg = G2[hashU32(mod(xi + dx, per), mod(yi + dy, per), 0, seed) & 7]
    return gg[0] * (xf - dx) + gg[1] * (yf - dy)
  }
  return lerp(lerp(g(0, 0), g(1, 0), u), lerp(g(0, 1), g(1, 1), u), v)
}

/** 周期 per の 2D Worley の F1（最も近い特徴点までの距離、セルの幅が 1） */
function worley2(x: number, y: number, per: number, seed: number): number {
  const xi = Math.floor(x)
  const yi = Math.floor(y)
  let best = 9
  for (let dy = -1; dy <= 1; dy++)
    for (let dx = -1; dx <= 1; dx++) {
      const cx = xi + dx
      const cy = yi + dy
      const h = hashU32(mod(cx, per), mod(cy, per), 0, seed)
      const px = cx + (h & 1023) / 1024
      const py = cy + ((h >>> 10) & 1023) / 1024
      const d = (px - x) ** 2 + (py - y) ** 2
      if (d < best) best = d
    }
  return Math.sqrt(best)
}

/**
 * 模様のずらし（texel）。プレビューの時刻（t ≈ 1000〜1600 s）に、V11 の空の 25〜30 %、V01 の空の 15 % 前後、
 * V09 の海の 20 % 前後に雲（の影）がかかる配置を、全体をずらして調べて選んだ値。
 */
const CONTENT_SHIFT: readonly [number, number] = [88, 16]
/** R の振幅（正規化した fBm に掛ける） */
const R_AMP = 0.45
/** G の下がり方（特徴点からの距離の割る数。大きいほど雲の塊が大きく、雲量が増える） */
const CELL_FALLOFF = 2.6

/**
 * 帯の行（v の texel）と B の値。芯（0）は v ≈ −176〜−59 m（島の影を引く点は v ≈ −210〜+45 m、太陽へ向かう光線が
 * 雲の層を通る所は v ≈ −245〜+5 m）、その外側の 2 行ずつで 1 へ戻す（雲を切らずに薄くする）。
 */
export const BAND_ROWS: ReadonlyArray<readonly [number, number]> = [
  [WEATHER_RES - 4, 0.75],
  [WEATHER_RES - 3, 0.35],
  [WEATHER_RES - 2, 0],
  [WEATHER_RES - 1, 0],
  [0, 0.35],
  [1, 0.75],
]
/** 開いた所の数（1 周の約 10 %） */
const OPENINGS = 26
/** プレビューの視点の時刻（この範囲では島に影がかからない） */
const PROTECT_T: readonly [number, number] = [0, 2600]

let data: Uint8Array | null = null
let openings: number[] = []

/** 主浜（V01 の浜の中ほど）の影を引く点の texel の列（u）を時刻から求める */
function shadowColumn(x: number, z: number, tAbs: number): number {
  const s = GLOBAL_UNIFORMS.uSunDir.value
  const k = (CLOUD.SHADOW_H - 1) / Math.max(s.y, 0.05)
  const px = x + s.x * k
  const pz = z + s.z * k
  const u = (px * WD[0] + pz * WD[1]) / CLOUD.STREET_STRETCH / WEATHER_TILE_M + cloudOffsetU(tAbs)
  return mod(u * WEATHER_RES - 0.5, WEATHER_RES)
}

/** 生成器（jobs で区切る）。終わると data が埋まる */
export function* weatherGenerator(): Generator<void, void, void> {
  if (data) return
  const N = WEATHER_RES
  const out = new Uint8Array(N * N * 4)
  const r = stream(SEED, 'sky/weather')
  const seeds = Array.from({ length: 8 }, () => Math.floor(r() * 2147483647))
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      // 模様をずらして、島の周り（V11・V01 の見る空）に雲がある配置にする
      const fx = (x + CONTENT_SHIFT[0]) / N
      const fy = (y + CONTENT_SHIFT[1]) / N
      let p = 0
      let amp = 1
      let norm = 0
      for (let o = 0; o < 5; o++) {
        const per = 4 << o
        p += amp * perlin2(fx * per, fy * per, per, seeds[0] + o)
        norm += amp
        amp *= 0.5
      }
      // R: 被覆の低周波の揺らぎ（coverageAt の (R − 0.5)·0.9 が ±0.08 前後になる振幅）
      p = clamp01((p / norm) * R_AMP + 0.5)
      // G: セル（特徴点の周り）。特徴点からの距離を CELL_FALLOFF で割って下げ、特徴点の近くだけが雲の閾値を超える
      const d12 = worley2(fx * 12, fy * 12, 12, seeds[1])
      const d24 = worley2(fx * 24, fy * 24, 24, seeds[2])
      const w = clamp01(0.7 * (1 - d12 / CELL_FALLOFF) + 0.3 * (1 - d24 / CELL_FALLOFF))
      const i = (y * N + x) * 4
      out[i] = Math.round(p * 255)
      out[i + 1] = Math.round(w * 255)
      out[i + 2] = 255
      out[i + 3] = 255
    }
    if ((y & 7) === 7) yield
  }
  // 帯: 帯を除いた被覆が大きい列から、保護する時刻を避けて開いた所を選ぶ
  const C = CLOUD_COVERAGE_VALUE
  const natural: Array<[number, number]> = []
  const mid = WEATHER_RES - 1
  for (let x = 0; x < N; x++) {
    const i = (mid * N + x) * 4
    const v = (out[i + 1] / 255) * 0.85 + (out[i] / 255 - 0.5) * 0.9
    natural.push([x, clamp01((v - (1 - C)) / C)])
  }
  const protectedCols = new Set<number>()
  for (let t = PROTECT_T[0]; t <= PROTECT_T[1]; t += 5) {
    for (const [px, pz] of [
      [-60, 0],
      [0, -26],
      [50, 5],
      [0, 30],
    ] as const) {
      const c = shadowColumn(px, pz, t)
      for (let d = -2; d <= 2; d++) protectedCols.add(mod(Math.round(c) + d, N))
    }
  }
  natural.sort((a, b) => b[1] - a[1])
  const picked: number[] = []
  const near = (c: number) => picked.some((p) => Math.min(mod(p - c, N), mod(c - p, N)) < 4)
  for (const [c] of natural) {
    if (picked.length >= OPENINGS) break
    if (protectedCols.has(c) || near(c)) continue
    picked.push(c)
  }
  for (const [row, b] of BAND_ROWS) for (let x = 0; x < N; x++) out[(row * N + x) * 4 + 2] = Math.round(b * 255)
  for (const c of picked) for (const [row] of BAND_ROWS) out[(row * N + c) * 4 + 2] = 255
  openings = picked.sort((a, b) => a - b)
  data = out
}

/** 天気のバイト列（無ければ同期で作る。約 30〜60 ms） */
export function ensureWeatherData(): Uint8Array {
  if (!data) {
    const g = weatherGenerator()
    while (!g.next().done) {
      /* 同期で最後まで進める */
    }
  }
  return data as Uint8Array
}

/** 開いた所の列（確かめ用） */
export function weatherOpenings(): readonly number[] {
  return openings
}

/** 天気のテクスチャ（呼ぶたびに新しく作る。呼び出し側が dispose する） */
export function createWeatherTexture(): DataTexture {
  const t = new DataTexture(ensureWeatherData(), WEATHER_RES, WEATHER_RES, RGBAFormat, UnsignedByteType)
  t.colorSpace = NoColorSpace
  t.wrapS = RepeatWrapping
  t.wrapT = RepeatWrapping
  t.magFilter = LinearFilter
  t.minFilter = LinearFilter
  t.generateMipmaps = false
  t.flipY = false
  t.needsUpdate = true
  return t
}

// ---------------------------------------------------------------------------
// 時刻からの移流（CPU で倍精度）
// ---------------------------------------------------------------------------

/** uCloudOffset.x（テクスチャの u）。天気の模様は風下へ |W| m/s で流れる */
export function cloudOffsetU(tAbs: number): number {
  return -scrollOf(WIND_SPEED_C / CLOUD.STREET_STRETCH, WEATHER_TILE_M, tAbs) / WEATHER_TILE_M
}

/** uCloudOffset・uCloudOffset3（形のノイズの移流、m、SHAPE_WRAP_M で折り返す）・uCloudEvolve を書く */
export function cloudAdvection(tAbs: number, outOffset: Vector2, outOffset3: Vector2): number {
  outOffset.set(cloudOffsetU(tAbs), 0)
  outOffset3.set(-scrollOf(CLOUD_WIND[0], SHAPE_WRAP_M, tAbs), -scrollOf(CLOUD_WIND[1], SHAPE_WRAP_M, tAbs))
  return scrollOf(EVOLVE_RATE, EVOLVE_WRAP, tAbs)
}

// ---------------------------------------------------------------------------
// CPU の写し
// ---------------------------------------------------------------------------

function sampleWeather(d: Uint8Array, u: number, v: number, out: number[]): void {
  const N = WEATHER_RES
  const cx = u * N - 0.5
  const cy = v * N - 0.5
  const x0 = Math.floor(cx)
  const y0 = Math.floor(cy)
  const fx = cx - x0
  const fy = cy - y0
  const xa = mod(x0, N)
  const xb = mod(x0 + 1, N)
  const ya = mod(y0, N)
  const yb = mod(y0 + 1, N)
  for (let k = 0; k < 4; k++) {
    const a = d[(ya * N + xa) * 4 + k]
    const b = d[(ya * N + xb) * 4 + k]
    const c = d[(yb * N + xa) * 4 + k]
    const e = d[(yb * N + xb) * 4 + k]
    out[k] = (a + (b - a) * fx + (c - a) * fy + (a - b - c + e) * fx * fy) / 255
  }
}

const tmpW = [0, 0, 0, 0]

/** GLSL の islCoverageAt と同じ（xz は世界座標、時刻は abs） */
export function coverageAt(x: number, z: number, tAbs: number, coverage: number = CLOUD_COVERAGE_VALUE): number {
  const d = ensureWeatherData()
  const u = (x * WD[0] + z * WD[1]) / CLOUD.STREET_STRETCH / WEATHER_TILE_M + cloudOffsetU(tAbs)
  const v = (x * PERP[0] + z * PERP[1]) / WEATHER_TILE_M
  sampleWeather(d, u, v, tmpW)
  const val = tmpW[1] * 0.85 + (tmpW[0] - 0.5) * 0.9
  return clamp01((val - (1 - coverage)) / coverage) * tmpW[2]
}

function smoothstep(a: number, b: number, x: number): number {
  const t = clamp01((x - a) / (b - a))
  return t * t * (3 - 2 * t)
}

/**
 * islCloudShadow の CPU の写し（0.25〜1）。太陽の向きに CLOUD.SHADOW_H まで延ばした点の被覆から求める。
 * y はその点の高さ（既定は浜の高さの目安 1 m）。
 */
export function sunCloudAt(x: number, z: number, tAbs: number, y: number = 1): number {
  const s = GLOBAL_UNIFORMS.uSunDir.value
  const k = (CLOUD.SHADOW_H - y) / Math.max(s.y, 0.05)
  const cov = coverageAt(x + s.x * k, z + s.z * k, tAbs)
  return 1 + (CLOUD_SHADOW_MIN - 1) * smoothstep(CLOUD_SHADOW_COV[0], CLOUD_SHADOW_COV[1], cov)
}

/**
 * 雲の影が主浜を横切る時刻（V01c）。V01 に写る浜（視点から 70 m 以内の地面、x −9〜27、z −48〜−22 の 187 点）を
 * sunCloudAt で調べ、一部が日陰（0.5 未満）で一部が日向（0.9 超）になる時刻（保護した 0〜2600 s の後）。
 */
export const SHOWCASE_T_CLOUDSHADOW: number = 3676
