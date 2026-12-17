/**
 * 雲の影（Spec §5.B の 7）。B が書く。
 *
 * float islCloudShadow(vec3 wpos);   // 0.25〜1。頂点で呼び、vIslSunCloud に入れる（cloudShadow feature が行う）
 *
 * 点から太陽の向きに CLOUD_SHADOW_H（1000 m）まで延ばした所の被覆（天気のテクスチャ。雲のキューブと同じ式・同じ移流）
 * から求める。閾値は CLOUD_SHADOW_COV（雲の形ができる被覆に合わせた値）。CPU の写しは src/world/sky/weather.ts の sunCloudAt。
 */
import { CLOUD_SHADOW_COV, CLOUD_SHADOW_MIN, WEATHER_GLSL } from '../sky/weather'
import { glslFloat, type GlslChunk } from './globals.glsl'

const VERTEX = /* glsl */ `
${WEATHER_GLSL}
float islCloudShadow(vec3 wpos){
  float k = (CLOUD_SHADOW_H - wpos.y) / max(uSunDir.y, 0.05);
  float cov = islCoverageAt(wpos.xz + uSunDir.xz * k);
  return mix(1.0, ${glslFloat(CLOUD_SHADOW_MIN)}, smoothstep(${glslFloat(CLOUD_SHADOW_COV[0])}, ${glslFloat(CLOUD_SHADOW_COV[1])}, cov));
}
`

export const CLOUD_SHADOW_CHUNK: GlslChunk = {
  uniforms: ['uWeather', 'uCloudOffset', 'uCloudCoverage', 'uSunDir'],
  vertex: VERTEX,
}
