/**
 * ワールド全体の定数（Spec §3.1）。
 *
 * - 単位はメートル・秒。+Y が上、+X が東、+Z が北。方位角は北（+Z）から東（+X）へ測る。
 * - GLSL 側の同じ値は `glsl/globals.glsl.ts` がここから `#define` を生成する。値を二重に書かない。
 */
import { NeutralToneMapping, type ToneMapping } from 'three'

export type Vec2 = readonly [number, number]
export type Vec3 = readonly [number, number, number]

/** すべての乱数の元 */
export const SEED = 20261217

/** 太陽の方位（度、北から東へ）と仰角（度）。南緯 17°・赤緯 0°・時角 30°（午後 2 時） */
export const SUN_AZ_DEG = 297
export const SUN_EL_DEG = 56

/** 方位・仰角（度）から、その方向へ向かう単位ベクトルを返す */
export function dirFromAzEl(azDeg: number, elDeg: number): [number, number, number] {
  const az = (azDeg * Math.PI) / 180
  const el = (elDeg * Math.PI) / 180
  const c = Math.cos(el)
  return [Math.sin(az) * c, Math.sin(el), Math.cos(az) * c]
}

/** 太陽へ向かう単位ベクトル（約 (−0.500, 0.828, 0.253)） */
export const SUN_DIR: Vec3 = dirFromAzEl(SUN_AZ_DEG, SUN_EL_DEG)
/** DirectionalLight の強さ */
export const SUN_INTENSITY = 3.05
/** 大気を通った太陽の色（仮。B が空の LUT の透過率から書き換える） */
export const SUN_COLOR = '#fff4e5'
/** 大気上端の太陽放射。空の LUT の倍率（目安。B が決める） */
export const E_SUN_TOA = 3.3

/** トーンマッピングと露出（露出は N3 で A が決める。目安） */
export const TONE_MAPPING: ToneMapping = NeutralToneMapping
export const EXPOSURE = 1.7

/** 地上の風が吹いていく向き（x, z）。東南東からの貿易風 */
export const WIND_DIR: Vec2 = [-0.9397, 0.342]
/** 地上の風速（m/s） */
export const WIND_SPEED = 6.0
/** 植物のシェーダーの風の強さの基準 */
export const WIND_STRENGTH = 0.5

/** 雲の高さの風（m/s）。約 7 m/s で西北西へ */
export const CLOUD_WIND: Vec2 = [-6.6, 2.4]
/** 貿易風積雲の層（m）と被覆の基準（§5.B） */
export const CLOUD = {
  BASE: 650,
  TOP: 2200,
  TOWER: 2800,
  COVERAGE: 0.3,
  STREET_STRETCH: 2.5,
  REPROJ_H: 1300,
  SHADOW_H: 1000,
} as const

/** 空気遠近の消散係数（/m）。視程 40 km の Koschmieder の式 3.912/V */
export const HAZE_BETA = 9.78e-5
/** 地球の半径（m）。水平線の計算 */
export const EARTH_R = 6.371e6

/** うねりの進む向き（南南東から北北西へ） */
export const WAVE_DIR: Vec2 = [-0.4226, 0.9063]

/** 遡上モデル（§4.4） */
export const SWASH = {
  T_MEAN: 7.5,
  T_SPREAD: 0.44,
  /** 前の波の引き波に次の波が重なる波の長さの延び */
  OVERLAP: 0.3,
  /** OVERLAP を持つ波の割合の逆数（4 波に 1 波） */
  OVERLAP_EVERY: 4,
  GROUP_T: 60,
  PU: 0.34,
  RMIN: -0.1,
  RMAX: 0.45,
  LOBE_AMP: 0.22,
  LOBE_SCALE: 5,
  TABLE: 64,
  CYCLE: 480,
  LOOKBACK: { high: 8, low: 4 },
} as const

/** 礁嶺の砕波（§3.3・§5.C）。CHANNELS は水路の方位 θ = atan2(z, x)（rad） */
export const REEF = {
  H0: 1.0,
  SHOAL: 1.3,
  BREAK: 0.78,
  CHANNELS: [-0.95, 2.2] as readonly number[],
} as const

/** 新しい / 古い漂着物の帯の高さ（m） */
export const WRACK_H = 0.47
export const WRACK_H2 = 0.77
/** 歩いて入れる最も深い地面の高さ（m） */
export const WADE_LIMIT_H = -0.9
/** シェーダーの uTime の周期（s） */
export const TIME_WRAP = 3600

/** 海岸の場のテクスチャ（§3.5） */
export const COAST = { HALF: 256, RES: 512, HI_HALF: 96, HI_RES: 768 } as const

/** 遠くの影を焼くための代理のメッシュの層 */
export const LAYER_FAR_SHADOW = 20
/** 1 つの program の fragment の sampler の上限（three の 3 個を含む） */
export const MAX_SAMPLERS = 14

/** プレイヤーの目の高さ（足元から。開発環境の 0.4 + 0.4 + 0.64） */
export const EYE_HEIGHT = 1.44
