/**
 * 共有の uniform（Spec §4.2）。値は同じ参照のまま書き換える。材質は参照をそのまま持つ
 * （patchMaterial が shader.uniforms[n] = GLOBAL_UNIFORMS[n] のように同じ参照を渡す）。
 *
 * 値を書いてよいのは表の所有者だけ:
 * - GLOBAL_UNIFORMS: A（時計・ティア・光・海岸の場）。uGroundMask は D、uFarShadow は A の Lighting
 * - SKY_UNIFORMS・envState: B
 * - WATER_UNIFORMS: C
 */
import {
  Color,
  DataTexture,
  HalfFloatType,
  LinearFilter,
  Matrix4,
  NoColorSpace,
  RedFormat,
  RGBAFormat,
  UnsignedByteType,
  Vector2,
  Vector3,
  Vector4,
  DataUtils,
  type IUniform,
  type Texture,
} from 'three'
import { COAST, E_SUN_TOA, SUN_COLOR, SUN_DIR, SUN_INTENSITY, SWASH, WIND_DIR, WIND_STRENGTH } from './constants'
import { DEFAULT_GROUND_MASK } from './groundMask'
import { SW_BASE, SW_TABLE } from './swash'

function u<T>(value: T): IUniform<T> {
  return { value }
}

function rgba8(r: number, g: number, b: number, a: number): DataTexture {
  const t = new DataTexture(new Uint8Array([r, g, b, a]), 1, 1, RGBAFormat, UnsignedByteType)
  t.colorSpace = NoColorSpace
  t.magFilter = LinearFilter
  t.minFilter = LinearFilter
  t.flipY = false
  t.needsUpdate = true
  return t
}

function r8(v: number): DataTexture {
  const t = new DataTexture(new Uint8Array([v]), 1, 1, RedFormat, UnsignedByteType)
  t.colorSpace = NoColorSpace
  t.magFilter = LinearFilter
  t.minFilter = LinearFilter
  t.flipY = false
  t.needsUpdate = true
  return t
}

/** 線形の放射輝度を半精度の 1×1 に入れる（空の LUT の仮の値） */
function rgbaHalf(r: number, g: number, b: number): DataTexture {
  const data = new Uint16Array([
    DataUtils.toHalfFloat(r),
    DataUtils.toHalfFloat(g),
    DataUtils.toHalfFloat(b),
    DataUtils.toHalfFloat(1),
  ])
  const t = new DataTexture(data, 1, 1, RGBAFormat, HalfFloatType)
  t.colorSpace = NoColorSpace
  t.magFilter = LinearFilter
  t.minFilter = LinearFilter
  t.flipY = false
  t.needsUpdate = true
  return t
}

function swTabValues(): Vector4[] {
  const out: Vector4[] = []
  for (let k = 0; k < SWASH.TABLE; k++) {
    out.push(new Vector4(SW_TABLE.S[k], SW_TABLE.D[k], SW_TABLE.amp[k], SW_TABLE.seed[k]))
  }
  return out
}

function swBaseValues(): Vector4[] {
  const out: Vector4[] = []
  for (let i = 0; i < 4; i++) out.push(new Vector4(SW_BASE[i * 4], SW_BASE[i * 4 + 1], SW_BASE[i * 4 + 2], SW_BASE[i * 4 + 3]))
  return out
}

/** 遠くの影の仮の値（白 = 日向） */
export const DEFAULT_FAR_SHADOW: DataTexture = r8(255)

export const GLOBAL_UNIFORMS: {
  uTime: IUniform<number>
  uSwTime: IUniform<number>
  /** 64 個。1 波ごとに (開始 S, 長さ D, 振幅 amp, 種 seed)（§4.4） */
  uSwTab: IUniform<Vector4[]>
  /** 4 個。長い記憶の LUT 16 点 */
  uSwBase: IUniform<Vector4[]>
  uSunDir: IUniform<Vector3>
  uSunColor: IUniform<Color>
  uSunIntensity: IUniform<number>
  uWindDir: IUniform<Vector2>
  uWindStrength: IUniform<number>
  uWindOffset: IUniform<Vector2>
  /** 1、VR 中は 0。細部の動的な分岐に使う（作り直しは要らない） */
  uDetail: IUniform<number>
  uCoastA: IUniform<Texture | null>
  uCoastB: IUniform<Texture | null>
  uHeightHi: IUniform<Texture | null>
  /** D が焼く。A は (0, 0, 1, 1) の 1×1 を置く */
  uGroundMask: IUniform<Texture>
  /** A の Lighting が焼く */
  uFarShadow: IUniform<Texture>
  uFarShadowMatrix: IUniform<Matrix4>
  /**
   * 動的な影の箱（A の Lighting が毎フレーム書く）。(中心 x, 中心 z, halfSize, 0)。地形の材質は、中心からの
   * 水平の距離（各軸の大きい方）が 0.8〜1.0 × halfSize の所から外で uFarShadow を混ぜる。既定は halfSize 1e9（混ぜない）
   */
  uShadowBox: IUniform<Vector4>
  /** (minX, minZ, 1/size, res) */
  uCoastXf: IUniform<Vector4>
  /** heightHi と groundMask の範囲（±96 m）。(minX, minZ, 1/size, res) */
  uHiXf: IUniform<Vector4>
} = {
  uTime: u(0),
  uSwTime: u(0),
  uSwTab: u(swTabValues()),
  uSwBase: u(swBaseValues()),
  uSunDir: u(new Vector3(SUN_DIR[0], SUN_DIR[1], SUN_DIR[2]).normalize()),
  uSunColor: u(new Color(SUN_COLOR)),
  uSunIntensity: u(SUN_INTENSITY),
  uWindDir: u(new Vector2(WIND_DIR[0], WIND_DIR[1]).normalize()),
  uWindStrength: u(WIND_STRENGTH),
  uWindOffset: u(new Vector2(0, 0)),
  uDetail: u(1),
  uCoastA: u<Texture | null>(null),
  uCoastB: u<Texture | null>(null),
  uHeightHi: u<Texture | null>(null),
  uGroundMask: u<Texture>(DEFAULT_GROUND_MASK),
  uFarShadow: u<Texture>(DEFAULT_FAR_SHADOW),
  uFarShadowMatrix: u(new Matrix4()),
  uShadowBox: u(new Vector4(0, 0, 1e9, 0)),
  uCoastXf: u(new Vector4(-COAST.HALF, -COAST.HALF, 1 / (2 * COAST.HALF), COAST.RES)),
  uHiXf: u(new Vector4(-COAST.HI_HALF, -COAST.HI_HALF, 1 / (2 * COAST.HI_HALF), COAST.HI_RES)),
}

/** 地平線の空の仮の色（線形の放射輝度。B が LUT に置き換える） */
export const DEFAULT_SKY_LUT: DataTexture = rgbaHalf(0.55, 0.75, 1.05)
/** 被覆 0 の天気（B = 0 で雲が無い） */
export const DEFAULT_WEATHER: DataTexture = rgba8(128, 0, 0, 255)

export const SKY_UNIFORMS: {
  uSkyLut: IUniform<Texture>
  uESun: IUniform<number>
  uWeather: IUniform<Texture>
  uCloudOffset: IUniform<Vector2>
  uCloudCoverage: IUniform<number>
} = {
  uSkyLut: u<Texture>(DEFAULT_SKY_LUT),
  uESun: u(E_SUN_TOA),
  uWeather: u<Texture>(DEFAULT_WEATHER),
  uCloudOffset: u(new Vector2(0, 0)),
  uCloudCoverage: u(0.3),
}

/** 白の 1×1（R = 泡のレース、G = 泡の粒、B = コースティクス） */
export const DEFAULT_WATER_DETAIL: DataTexture = rgba8(255, 255, 255, 255)

const K_INSCATTER = 1.0
const SKY_IRR = 0.3

export const WATER_UNIFORMS: {
  /** RGBA8、R = 泡のレース、G = 泡の粒、B = コースティクス（1 枚の sampler にまとめる） */
  uWaterDetail: IUniform<Texture>
  uSigmaA: IUniform<Vector3>
  uSigmaS: IUniform<Vector3>
  uInscatter: IUniform<Vector3>
  uDeepUpwell: IUniform<Vector3>
  /** 4 個。(x, z, 速さ, 有効)。ローカルの利用者と最大 3 人の他の利用者 */
  uWaders: IUniform<Vector4[]>
} = {
  uWaterDetail: u<Texture>(DEFAULT_WATER_DETAIL),
  uSigmaA: u(new Vector3(0.45, 0.065, 0.028)),
  uSigmaS: u(new Vector3(0.012, 0.016, 0.022)),
  uInscatter: u(
    new Vector3(0.004, 0.03, 0.062).multiplyScalar(K_INSCATTER * ((SUN_INTENSITY * SUN_DIR[1]) / Math.PI + SKY_IRR / Math.PI)),
  ),
  uDeepUpwell: u(new Vector3(0.004, 0.025, 0.045)),
  uWaders: u([new Vector4(), new Vector4(), new Vector4(), new Vector4()]),
}

export const envState: {
  /** 陸用の環境マップを設定した */
  ready: boolean
  /** 雲のキューブの最初の埋めが終わった */
  cloudsFilled: boolean
  /** 海用の PMREM（下半球が海の色） */
  oceanEnv: Texture | null
  listeners: Set<() => void>
} = {
  ready: false,
  cloudsFilled: false,
  oceanEnv: null,
  listeners: new Set(),
}

/** envState を書き換えた後に呼ぶ（B） */
export function notifyEnv(): void {
  for (const l of envState.listeners) l()
}

/**
 * モジュールに置いた 1×1 の既定のテクスチャの GPU の資源を返す（World のアンマウント。FieldGate が呼ぶ）。
 * CPU の画素は残るので、次に使われたら three が送り直す（Spec §4.6 の寿命）。
 */
export function releaseDefaultTextures(): void {
  for (const t of [DEFAULT_FAR_SHADOW, DEFAULT_GROUND_MASK, DEFAULT_SKY_LUT, DEFAULT_WEATHER, DEFAULT_WATER_DETAIL]) t.dispose()
}

/** 時間に依る共有の uniform を初期値に戻す（World のアンマウント） */
export function resetTimeUniforms(): void {
  GLOBAL_UNIFORMS.uTime.value = 0
  GLOBAL_UNIFORMS.uSwTime.value = 0
  GLOBAL_UNIFORMS.uWindOffset.value.set(0, 0)
  GLOBAL_UNIFORMS.uDetail.value = 1
}
