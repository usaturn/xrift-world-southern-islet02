/**
 * 海の材質と、その材質だけの uniform（Spec §5.C）。
 *
 * - MeshPhysicalMaterial + patchMaterial。ior 1.333、事前乗算のアルファ（One / OneMinusSrcAlpha、
 *   アルファも One / OneMinusSrcAlpha。地形の外の沖で後ろに何も無い画素もキャンバスのアルファが 1 になり、ページの背景が透けない）、depthWrite、renderOrder −1（Ocean が置く）、
 *   polygonOffset（−1, −4）、両面を 1 回で描く（forceSinglePass。2 回に分けると裏面の色が透けて見える）。
 * - 時間で変わる値は updateOceanUniforms が CPU の倍精度で求める（Gerstner の位相、傾きの表・泡・コースティクスの移動量、
 *   屈折の揺らぎの位相）。
 */
import {
  Color,
  CustomBlending,
  DoubleSide,
  type IUniform,
  MeshPhysicalMaterial,
  OneFactor,
  OneMinusSrcAlphaFactor,
  type Texture,
  Vector2,
  Vector4,
} from 'three'
import { phaseOf, scrollOf } from '../clock'
import { WAVE_DIR, WIND_DIR } from '../constants'
import { FOAM_REPEAT } from '../glsl/foam.glsl'
import { UNDERWATER_BIND, WOBBLE_WAVES } from '../glsl/underwater.glsl'
import type { QualityTier } from '../quality'
import { patchMaterial, type Injection } from '../shaderPatch'
import { WATER_UNIFORMS } from '../uniforms'
import type { GridParams } from './grid'
import {
  FRAGMENT_EMISSIVE,
  FRAGMENT_LIGHTS_END,
  FRAGMENT_IBL,
  FRAGMENT_NORMAL,
  FRAGMENT_OUTPUT,
  FRAGMENT_PRELUDE,
  FRAGMENT_ROUGHNESS,
  FRAGMENT_SURFACE,
  oceanDefines,
  VERTEX_BEGIN,
  VERTEX_MAIN,
  VERTEX_PRELUDE,
} from './oceanGlsl'
import { SEA_STATE, wavesFor, writeWaveUniforms, type GerstnerWave } from './waves'

export interface OceanUniforms {
  uGW: IUniform<Vector4[]>
  uGP: IUniform<Vector4[]>
  /** (A, b, 海の状態の倍率, 0) */
  uOcGrid: IUniform<Vector4>
  uOcSlope: IUniform<Texture>
  /** 傾きの表の 3 層の移動量（1 回目の xy、2 回目の xy、繰り返し単位） */
  uSlOfs0: IUniform<Vector4>
  uSlOfs1: IUniform<Vector4>
  uSlOfs2: IUniform<Vector4>
  /** (漂う泡の移動量 xy（m）, 0, 0) */
  uOcDrift: IUniform<Vector4>
  /** 細かい傾きより短い波の傾きの分散（近く、遠く） */
  uOcRough: IUniform<Vector2>
}

/** 傾きの表の 3 層: 繰り返しの長さ L（m）と、模様を動かす速さ（m/s。表の代表の波長 L/8 の深水の位相速度） */
const LAYERS: ReadonlyArray<{ L: number; speed: number }> = [9, 2.7, 0.55].map((L) => ({
  L,
  speed: Math.max(0.23, Math.sqrt((9.81 * (L / 8)) / (2 * Math.PI))),
}))

/** 漂う泡の速さ（m/s、うねりの向き） */
const DRIFT_SPEED = 0.08
/** コースティクスの 2 枚の移動（繰り返し単位/s） */
const CAUSTIC_SPEED: ReadonlyArray<readonly [number, number]> = [
  [0.043, -0.021],
  [-0.017, 0.037],
]

export function makeOceanUniforms(tier: QualityTier, grid: GridParams, slope: Texture): { u: OceanUniforms; waves: readonly GerstnerWave[] } {
  const waves = wavesFor(tier)
  const u: OceanUniforms = {
    uGW: { value: waves.map(() => new Vector4()) },
    uGP: { value: waves.map(() => new Vector4()) },
    uOcGrid: { value: new Vector4(grid.a, grid.b, SEA_STATE, 0) },
    uOcSlope: { value: slope },
    uSlOfs0: { value: new Vector4() },
    uSlOfs1: { value: new Vector4() },
    uSlOfs2: { value: new Vector4() },
    uOcDrift: { value: new Vector4() },
    uOcRough: { value: new Vector2(0.0025, 0.0075) },
  }
  writeWaveUniforms(waves, 0, u.uGW.value, u.uGP.value)
  return { u, waves }
}

const WOBBLE_OMEGA = WOBBLE_WAVES.map(([lambda]) => Math.sqrt(9.81 * ((2 * Math.PI) / lambda)))

/** 毎フレーム: 位相と移動量を倍精度で求めて uniform に書く */
export function updateOceanUniforms(u: OceanUniforms, waves: readonly GerstnerWave[], tAbs: number): void {
  writeWaveUniforms(waves, tAbs, null, u.uGP.value)
  const ofs = [u.uSlOfs0.value, u.uSlOfs1.value, u.uSlOfs2.value]
  for (let i = 0; i < LAYERS.length; i++) {
    const { L, speed } = LAYERS[i]
    // 模様を表の向き（風の向き）へ動かす: 参照の uv は −(v/L)·風の向き。2 回目は少し遅く、始まりをずらす
    const vx = (-speed / L) * WIND_DIR[0]
    const vz = (-speed / L) * WIND_DIR[1]
    ofs[i].set(scrollOf(vx, 1, tAbs), scrollOf(vz, 1, tAbs), (0.37 + scrollOf(vx * 0.93, 1, tAbs)) % 1, (0.61 + scrollOf(vz * 0.93, 1, tAbs)) % 1)
  }
  u.uOcDrift.value.set(scrollOf(DRIFT_SPEED * WAVE_DIR[0], FOAM_REPEAT, tAbs), scrollOf(DRIFT_SPEED * WAVE_DIR[1], FOAM_REPEAT, tAbs), 0, 0)
  const co = UNDERWATER_BIND.uCaustOfs.value
  co.set(
    scrollOf(CAUSTIC_SPEED[0][0], 1, tAbs),
    scrollOf(CAUSTIC_SPEED[0][1], 1, tAbs),
    scrollOf(CAUSTIC_SPEED[1][0], 1, tAbs),
    scrollOf(CAUSTIC_SPEED[1][1], 1, tAbs),
  )
  const wb = UNDERWATER_BIND.uWobble.value
  wb.set(phaseOf(WOBBLE_OMEGA[0], 0.3, tAbs), phaseOf(WOBBLE_OMEGA[1], 2.1, tAbs), phaseOf(WOBBLE_OMEGA[2], 4.4, tAbs), wb.w)
}

export function makeOceanMaterial(tier: QualityTier, envMap: Texture | null, u: OceanUniforms): MeshPhysicalMaterial {
  const mat = new MeshPhysicalMaterial({
    color: new Color(0, 0, 0),
    roughness: 0.1,
    metalness: 0,
    ior: 1.333,
    envMap,
    envMapIntensity: 1,
    transparent: true,
    depthWrite: true,
    side: DoubleSide,
    blending: CustomBlending,
    blendSrc: OneFactor,
    blendDst: OneMinusSrcAlphaFactor,
    blendSrcAlpha: OneFactor,
    blendDstAlpha: OneMinusSrcAlphaFactor,
    premultipliedAlpha: false,
    fog: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -4,
  })
  mat.forceSinglePass = true
  mat.name = 'ocean/surface'
  const inject: Injection[] = [
    { stage: 'vertex', anchor: '#include <common>', where: 'after', code: VERTEX_PRELUDE, label: 'ocean/vprelude' },
    { stage: 'vertex', anchor: '#include <beginnormal_vertex>', where: 'replace', code: VERTEX_MAIN, label: 'ocean/vmain' },
    { stage: 'vertex', anchor: '#include <begin_vertex>', where: 'replace', code: VERTEX_BEGIN, label: 'ocean/vbegin' },
    { stage: 'fragment', anchor: '#include <common>', where: 'after', code: FRAGMENT_PRELUDE, label: 'ocean/fprelude' },
    { stage: 'fragment', anchor: '#include <color_fragment>', where: 'after', code: FRAGMENT_SURFACE, label: 'ocean/surface' },
    { stage: 'fragment', anchor: '#include <roughnessmap_fragment>', where: 'after', code: FRAGMENT_ROUGHNESS, label: 'ocean/rough' },
    { stage: 'fragment', anchor: '#include <normal_fragment_maps>', where: 'after', code: FRAGMENT_NORMAL, label: 'ocean/normal' },
    { stage: 'fragment', anchor: '#include <emissivemap_fragment>', where: 'after', code: FRAGMENT_EMISSIVE, label: 'ocean/emissive' },
    { stage: 'fragment', anchor: '#include <lights_fragment_maps>', where: 'after', code: FRAGMENT_IBL, label: 'ocean/ibl' },
    { stage: 'fragment', anchor: '#include <lights_fragment_end>', where: 'after', code: FRAGMENT_LIGHTS_END, label: 'ocean/lightsEnd' },
    { stage: 'fragment', anchor: '#include <opaque_fragment>', where: 'replace', code: FRAGMENT_OUTPUT, label: 'ocean/output' },
  ]
  return patchMaterial(mat, {
    key: 'ocean/surface',
    tier,
    features: ['noise', 'worldPos', 'coast', 'swash', 'foam', 'aerial', 'cloudShadow', 'lightHook'],
    defines: oceanDefines({ waves: u.uGW.value.length, high: tier === 'high', env: envMap !== null }),
    uniforms: {
      ...(u as unknown as Record<string, IUniform>),
      uInscatter: WATER_UNIFORMS.uInscatter,
      uWaders: WATER_UNIFORMS.uWaders as unknown as IUniform,
    },
    inject,
  })
}
