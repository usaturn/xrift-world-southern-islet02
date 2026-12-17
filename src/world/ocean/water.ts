/**
 * WATER_UNIFORMS の値（Spec §4.2・§5.C。値を書くのは C）。Ocean のマウントで入れ、アンマウントで既定へ戻す。
 *
 * - uInscatter = (0.004, 0.030, 0.062)·K·(SUN_INTENSITY·SUN_DIR.y/π + 空の照度/π)。深い水の柱が上へ返す光（線形の放射輝度）。
 *   K は V09・V01 のラグーンの色（N7）と礁の外の深い海の濃さが合うように決めた。
 * - uDeepUpwell: 地平線の近くの遠い海（islFarSea）が使う、深い海から上がってくる光。
 * - uWaterDetail: 泡のレース・泡の粒・コースティクス（textures.ts）。
 */
import type { Texture } from 'three'
import { SUN_DIR, SUN_INTENSITY } from '../constants'
import { DEFAULT_WATER_DETAIL, WATER_UNIFORMS } from '../uniforms'

/** 内側の散乱の倍率 */
export const K_INSCATTER = 3.0
/** 空の照度（太陽を除く、線形） */
export const SKY_IRRADIANCE = 0.5

const BASE: readonly [number, number, number] = [0.004, 0.03, 0.062]
const UPWELL: readonly [number, number, number] = [0.004, 0.025, 0.045]

export function inscatterScale(): number {
  return K_INSCATTER * ((SUN_INTENSITY * Math.max(SUN_DIR[1], 0)) / Math.PI + SKY_IRRADIANCE / Math.PI)
}

export function applyWaterUniforms(detail: Texture): void {
  const W = WATER_UNIFORMS
  W.uWaterDetail.value = detail
  const k = inscatterScale()
  W.uInscatter.value.set(BASE[0] * k, BASE[1] * k, BASE[2] * k)
  W.uDeepUpwell.value.set(UPWELL[0] * k, UPWELL[1] * k, UPWELL[2] * k)
  for (const w of W.uWaders.value) w.set(0, 0, 0, 0)
}

export function resetWaterUniforms(detail: Texture): void {
  const W = WATER_UNIFORMS
  if (W.uWaterDetail.value === detail) W.uWaterDetail.value = DEFAULT_WATER_DETAIL
  for (const w of W.uWaders.value) w.set(0, 0, 0, 0)
}
