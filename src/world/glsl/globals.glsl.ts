/**
 * 共有の GLSL の宣言（Spec §3.1・§4.3）。
 *
 * - `#define` は constants.ts から生成する。値を二重に書かない。
 *   GLSL ES 3.00 は int から float へ暗黙に変換しないので、整数でも `256.0` のように小数点を付け、すべて括弧で囲む。
 *   int として使う名前（SW_TABLE・SW_LOOKBACK）だけは整数のまま書く。
 * - 共有の uniform の宣言は UNIFORM_DECLS に 1 か所だけ書く。patchMaterial が、使う feature の分だけを
 *   両方のステージの前置き（`#include <common>` の直後）に入れ、同じ参照を shader.uniforms に渡す。
 */
import type { IUniform } from 'three'
import {
  CLOUD,
  CLOUD_WIND,
  COAST,
  E_SUN_TOA,
  EARTH_R,
  HAZE_BETA,
  REEF,
  SUN_INTENSITY,
  SWASH,
  TIME_WRAP,
  WADE_LIMIT_H,
  WAVE_DIR,
  WIND_DIR,
  WIND_SPEED,
  WIND_STRENGTH,
  WRACK_H,
  WRACK_H2,
  type Vec2,
} from '../constants'
import type { QualityTier } from '../quality'

/**
 * 共有の GLSL の部品。各 `glsl/*.glsl.ts` がこの形で書き出し、patchMaterial の feature が使う。
 * - uniforms: UNIFORM_DECLS にある共有の uniform の名前（宣言と結び付けを patchMaterial が行う）
 * - bind: このチャンクが自分のコードの中で宣言する uniform と、その値（同じ参照を全材質で共有する）
 * - vertex・fragment: そのステージの前置きに入れるコード（関数・varying の宣言）
 */
export interface GlslChunk {
  uniforms?: readonly string[]
  bind?: Record<string, IUniform>
  vertex?: string
  fragment?: string
}

/** 数値を GLSL の float リテラルにする（整数でも小数点を付け、括弧で囲む） */
export function glslFloat(v: number): string {
  const s = Number.isInteger(v) ? v.toFixed(1) : String(v)
  return `(${s})`
}

function vec2(a: Vec2): string {
  return `vec2(${glslFloat(a[0])}, ${glslFloat(a[1])})`
}

function norm2(a: Vec2): Vec2 {
  const l = Math.hypot(a[0], a[1])
  return [a[0] / l, a[1] / l]
}

/** constants.ts から作る `#define` の一覧（ティアで変わる SW_LOOKBACK を含む） */
export function glslDefines(tier: QualityTier): string {
  const floats: Record<string, number> = {
    ISL_TAU: Math.PI * 2,
    SW_T_MEAN: SWASH.T_MEAN,
    SW_PU: SWASH.PU,
    SW_RMIN: SWASH.RMIN,
    SW_RMAX: SWASH.RMAX,
    SW_LOBE_AMP: SWASH.LOBE_AMP,
    SW_LOBE_SCALE: SWASH.LOBE_SCALE,
    SW_GROUP_T: SWASH.GROUP_T,
    SW_CYCLE: SWASH.CYCLE,
    REEF_H0: REEF.H0,
    REEF_SHOAL: REEF.SHOAL,
    REEF_BREAK: REEF.BREAK,
    WRACK_H: WRACK_H,
    WRACK_H2: WRACK_H2,
    WADE_LIMIT_H: WADE_LIMIT_H,
    TIME_WRAP: TIME_WRAP,
    COAST_HALF: COAST.HALF,
    COAST_RES: COAST.RES,
    COAST_HI_HALF: COAST.HI_HALF,
    COAST_HI_RES: COAST.HI_RES,
    HAZE_BETA: HAZE_BETA,
    EARTH_R: EARTH_R,
    WIND_SPEED: WIND_SPEED,
    WIND_STRENGTH: WIND_STRENGTH,
    CLOUD_BASE: CLOUD.BASE,
    CLOUD_TOP: CLOUD.TOP,
    CLOUD_TOWER: CLOUD.TOWER,
    CLOUD_COVERAGE: CLOUD.COVERAGE,
    CLOUD_STREET_STRETCH: CLOUD.STREET_STRETCH,
    CLOUD_REPROJ_H: CLOUD.REPROJ_H,
    CLOUD_SHADOW_H: CLOUD.SHADOW_H,
    SUN_INTENSITY: SUN_INTENSITY,
    E_SUN_TOA: E_SUN_TOA,
  }
  const ints: Record<string, number> = {
    SW_TABLE: SWASH.TABLE,
    SW_LOOKBACK: SWASH.LOOKBACK[tier],
  }
  const vecs: Record<string, string> = {
    WIND_DIR: vec2(norm2(WIND_DIR)),
    WAVE_DIR: vec2(norm2(WAVE_DIR)),
    CLOUD_WIND: vec2(CLOUD_WIND),
    CLOUD_WIND_DIR: vec2(norm2(CLOUD_WIND)),
  }
  const lines: string[] = []
  for (const [k, v] of Object.entries(floats)) lines.push(`#define ${k} ${glslFloat(v)}`)
  for (const [k, v] of Object.entries(ints)) lines.push(`#define ${k} ${v}`)
  for (const [k, v] of Object.entries(vecs)) lines.push(`#define ${k} ${v}`)
  return lines.join('\n')
}

/** 共有の uniform の宣言（GLOBAL_UNIFORMS・SKY_UNIFORMS・WATER_UNIFORMS のすべて） */
export const UNIFORM_DECLS: Readonly<Record<string, string>> = {
  // GLOBAL_UNIFORMS
  uTime: 'uniform float uTime;',
  uSwTime: 'uniform float uSwTime;',
  uSwTab: `uniform vec4 uSwTab[${SWASH.TABLE}];`,
  uSwBase: 'uniform vec4 uSwBase[4];',
  uSunDir: 'uniform vec3 uSunDir;',
  uSunColor: 'uniform vec3 uSunColor;',
  uSunIntensity: 'uniform float uSunIntensity;',
  uWindDir: 'uniform vec2 uWindDir;',
  uWindStrength: 'uniform float uWindStrength;',
  uWindOffset: 'uniform vec2 uWindOffset;',
  uDetail: 'uniform float uDetail;',
  uCoastA: 'uniform sampler2D uCoastA;',
  uCoastB: 'uniform sampler2D uCoastB;',
  uHeightHi: 'uniform sampler2D uHeightHi;',
  uGroundMask: 'uniform sampler2D uGroundMask;',
  uFarShadow: 'uniform sampler2D uFarShadow;',
  uFarShadowMatrix: 'uniform mat4 uFarShadowMatrix;',
  uShadowBox: 'uniform vec4 uShadowBox;',
  uCoastXf: 'uniform vec4 uCoastXf;',
  uHiXf: 'uniform vec4 uHiXf;',
  // SKY_UNIFORMS
  uSkyLut: 'uniform sampler2D uSkyLut;',
  uESun: 'uniform float uESun;',
  uWeather: 'uniform sampler2D uWeather;',
  uCloudOffset: 'uniform vec2 uCloudOffset;',
  uCloudCoverage: 'uniform float uCloudCoverage;',
  // WATER_UNIFORMS
  uWaterDetail: 'uniform sampler2D uWaterDetail;',
  uSigmaA: 'uniform vec3 uSigmaA;',
  uSigmaS: 'uniform vec3 uSigmaS;',
  uInscatter: 'uniform vec3 uInscatter;',
  uDeepUpwell: 'uniform vec3 uDeepUpwell;',
  uWaders: 'uniform vec4 uWaders[4];',
}

/** どの材質の前置きにも入れる uniform（使わなければコンパイラが消す） */
export const CORE_UNIFORMS: readonly string[] = ['uTime', 'uDetail', 'uSunDir', 'uSunColor', 'uSunIntensity']
