/**
 * 直接光の差し替え（雲の影・葉の透光）と空の見え方（Spec §4.3）。
 *
 * - LIGHT_HOOK_INJECT: `#include <lights_physical_pars_fragment>` の直後で RE_Direct を islRE_Direct に差し替える。
 *   雲の影（頂点で引いた vIslSunCloud、cloudShadow feature が作る）を全部の直接光に掛け、ISL_FOLIAGE が定義された
 *   材質には葉の透光を足す。ISL_FAR_SHADOW が定義された材質（地形）は、動的な影の箱の外で遠くの影（uFarShadow、
 *   Lighting が焼く。1 = 日向）を掛ける。uniform の宣言は LIGHT_HOOK_CHUNK（使わない材質ではコンパイラが消す）。RE_Direct_Physical と material.diffuseColor は three r176 と r183 の両方にある。
 *   （r183 の material.diffuseColor は金属度を掛ける前の色、r176 は掛けた後。葉は金属度 0 なので同じ）
 * - SKY_VIS: 木陰の空の見え方。`<lights_fragment_maps>` の後で irradiance・iblIrradiance・radiance に掛ける。
 *   islSkyVis(wpos, crownH) は groundMask.b を引く。ISL_SKYVIS_HEIGHT を定義した材質だけ、heightHi から地面からの
 *   高さを求め、高さ crownH で 1 へ戻す（地面に接する材質は定義しない。heightHi の sampler を使わずに済む）。
 */
import type { GlslChunk } from './globals.glsl'

/** `#include <lights_physical_pars_fragment>` の直後に入れる */
export const LIGHT_HOOK_INJECT = /* glsl */ `
uniform vec3 uTransColor; uniform float uTransStrength;   // ISL_FOLIAGE のときだけ使う
void islRE_Direct(const in IncidentLight L0, const in vec3 P, const in vec3 N, const in vec3 V, const in vec3 Ncc, const in PhysicalMaterial m, inout ReflectedLight r){
  IncidentLight L = L0; L.color *= vIslSunCloud;            // L0.color は影を掛けた後
#ifdef ISL_FAR_SHADOW
  {
    // 動的な影の箱の外（中心から 0.8〜1.0 × halfSize）で、焼いた遠くの影（1 = 日向）を混ぜる
    vec2 islBd = abs(vIslWorldPos.xz - uShadowBox.xy) / uShadowBox.z;
    float islOut = smoothstep(0.8, 1.0, max(islBd.x, islBd.y));
    if (islOut > 0.0) {
      vec4 islFc = uFarShadowMatrix * vec4(vIslWorldPos, 1.0);
      L.color *= mix(1.0, texture(uFarShadow, islFc.xy).r, islOut);
    }
  }
#endif
  RE_Direct_Physical(L, P, N, V, Ncc, m, r);
#ifdef ISL_FOLIAGE
  float back = saturate(dot(-N, L.direction));
  float fwd  = pow(saturate(dot(V, -L.direction)), 4.0);
  r.directDiffuse += L.color * m.diffuseColor * uTransColor * uTransStrength * (0.35 * back + 0.65 * fwd);
#endif
}
#undef RE_Direct
#define RE_Direct islRE_Direct
`

/** lightHook が使う共有の uniform（ISL_FAR_SHADOW の材質だけが実際に読む） */
export const LIGHT_HOOK_CHUNK: GlslChunk = {
  uniforms: ['uFarShadow', 'uFarShadowMatrix', 'uShadowBox'],
}

const SKY_VIS_SRC = /* glsl */ `
float islSkyVis(vec3 wpos, float crownH){
  float b = texture(uGroundMask, (wpos.xz - uHiXf.xy) * uHiXf.z).b;
#ifdef ISL_SKYVIS_HEIGHT
  float h = max(wpos.y - islHeightHi(wpos.xz), 0.0);
  return mix(b, 1.0, crownH > 0.0 ? smoothstep(0.0, crownH, h) : 0.0);
#else
  return b;
#endif
}
`

export const SKY_VIS_CHUNK: GlslChunk = {
  uniforms: ['uGroundMask', 'uHiXf'],
  fragment: SKY_VIS_SRC,
}

/** `#include <lights_fragment_maps>` の後に入れる */
export const SKY_VIS_INJECT = /* glsl */ `
{
  float islSv = islSkyVis(vIslWorldPos, uCrownH);
  irradiance *= islSv; iblIrradiance *= islSv;
#if defined( RE_IndirectSpecular )
  radiance *= mix(1.0, islSv, 0.7);
#endif
}
`
