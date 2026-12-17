/**
 * 海岸の場（Spec §3.5・§4.3）。
 * - islCoastA: coastA は NEAREST の RGBA32F なので手動の双線形。頂点だけで読む（断片では読まない）。
 *   (R = 高さ H、G = 汀線までの符号付き距離、B = Ta − TaMin、A = Tas)。範囲外は (−60, −300, …)。
 * - islCoastB: (R = 露出度 E、G = 海草、B = サンゴ片・岩、A = 上流の礁嶺の水深 0〜2 m を 0〜1)。
 * - islHeightHi: heightCoast の 0.25 m 格子（±96 m）。
 * - islWrackH・islWrackH2・islWrackMask: TS の field.wrackH・wrackH2・wrackMask と同じ式。
 */
import type { GlslChunk } from './globals.glsl'

const VERTEX_ONLY = /* glsl */ `
vec4 islCoastA(vec2 xz){
  vec2 g = (xz - uCoastXf.xy) * uCoastXf.z * uCoastXf.w - 0.5;
  vec2 i = floor(g), f = g - i;
  ivec2 c = ivec2(clamp(i, vec2(0.0), vec2(uCoastXf.w - 2.0)));
  vec4 a = texelFetch(uCoastA, c, 0), b = texelFetch(uCoastA, c + ivec2(1, 0), 0);
  vec4 d = texelFetch(uCoastA, c + ivec2(0, 1), 0), e = texelFetch(uCoastA, c + ivec2(1, 1), 0);
  vec4 v = mix(mix(a, b, f.x), mix(d, e, f.x), f.y);
  return any(greaterThan(abs(xz), vec2(COAST_HALF))) ? vec4(-60.0, -300.0, v.b, v.a) : v;
}
`

const COMMON = /* glsl */ `
vec4 islCoastB(vec2 xz){ return texture(uCoastB, (xz - uCoastXf.xy) * uCoastXf.z); }
float islHeightHi(vec2 xz){ return texture(uHeightHi, (xz - uHiXf.xy) * uHiXf.z).r; }
float islWrackH(vec2 xz){ return WRACK_H + 0.06 * (2.0 * islVnoise(xz / 9.0) - 1.0); }
float islWrackH2(vec2 xz){ return WRACK_H2 + 0.06 * (2.0 * islVnoise(xz / 9.0 + vec2(31.0, 0.0)) - 1.0); }
float islWrackMask(vec2 xz){ return smoothstep(0.35, 0.6, 0.5 + 0.5 * islFbm(xz / 7.0, 3)); }
`

export const COAST_CHUNK: GlslChunk = {
  uniforms: ['uCoastA', 'uCoastB', 'uHeightHi', 'uCoastXf', 'uHiXf'],
  vertex: VERTEX_ONLY + COMMON,
  fragment: COMMON,
}
