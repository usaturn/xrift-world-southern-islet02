/**
 * 風と突風（Spec §4.5）。TS の wind.ts の gust と同じ式。
 * uWindOffset = mod(WIND_DIR · 5 · tAbs · 0.045, 2560) を CPU で計算する（約 5 m/s で風下へ流れる突風の場）。
 */
import type { GlslChunk } from './globals.glsl'

const SRC = /* glsl */ `
float islGust(vec2 xz){
  vec2 gp = xz * 0.045 - uWindOffset;
  float g = islVnoise(gp) * 0.65 + islVnoise(gp * 2.3 + 7.1) * 0.35;
  return uWindStrength * (0.35 + 1.1 * g * g) / 0.5;   // WIND_STRENGTH 0.5 のとき 0.35〜1.45
}
`

export const WIND_CHUNK: GlslChunk = {
  uniforms: ['uWindDir', 'uWindStrength', 'uWindOffset'],
  vertex: SRC,
  fragment: SRC,
}
