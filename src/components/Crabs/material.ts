/**
 * カニの材質（Spec §5.F）。部品の InstancedMesh はすべて 1 つの材質（1 つの program）を使う。
 *
 * - MeshStandardMaterial + patchMaterial（雲の影・直接光の差し替え・木陰の空の見え方）。頂点色は sRGB の Uint8、
 *   種の色は instanceColor（sRGB）。srgbVertexColor が掛けた後の vColor を線形へ戻す。
 * - 模様は物体の座標（vObj）と aPart.z の番号で分ける（geometry.ts の表）。甲の 3 色の斑点・細かい粒（凹凸）、
 *   脚の帯と縁の暗い毛、はさみの粒、角膜（暗い灰、明るい帯、粗さ 0.25）、角、ヤドカリの殻の模様。
 * - 粗さは aPart.x、濡れ（aInst.z）で 0.25 へ寄せて暗くする。AO は aPart.y を環境光に掛ける（腹側 0.5、関節 0.7）。
 * - 直接光: 回り込み（wrap 0.4）と薄い脚の透光（(1, 0.75, 0.5)·0.2）を aPart.w の割合で足す（RE_Direct を包む）。
 *
 * 痕跡の材質（traceMaterial）と脚の影（legShadowMaterial）は乗算（MultiplyBlending、premultipliedAlpha true）、
 * depthWrite false、renderOrder −2、polygonOffset。
 */
import {
  DoubleSide,
  MeshStandardMaterial,
  MultiplyBlending,
  ShaderMaterial,
  type Texture,
  Vector3,
} from 'three'
import { SUN_DIR } from '../../world/constants'
import type { QualityTier } from '../../world/quality'
import { patchMaterial } from '../../world/shaderPatch'

const V_COMMON = /* glsl */ `
attribute vec4 aPart;
attribute vec2 aUv;
attribute vec4 aInst;
varying vec4 vPart;
varying vec4 vInst;
varying vec3 vObj;
varying vec2 vCUv;
`

const V_BEGIN = /* glsl */ `
vPart = aPart; vInst = aInst; vObj = position; vCUv = aUv;
{
  float crabCode = aPart.z;
  // 角はスナガニだけ（aInst.w = 1）。ほかは角膜の先に畳む
  if (crabCode > 5.5 && crabCode < 6.5 && aInst.w < 0.5) transformed = vec3(0.9, -0.02, 0.0);
}
`

const F_COMMON = /* glsl */ `
varying vec4 vPart;
varying vec4 vInst;
varying vec3 vObj;
varying vec2 vCUv;
// three の perturbNormalArb と同じ（高さ h は m）
vec3 crabBump(vec3 surfPos, vec3 N, float h){
  vec3 dpx = dFdx(surfPos); vec3 dpy = dFdy(surfPos);
  float dhx = dFdx(h); float dhy = dFdy(h);
  vec3 r1 = cross(dpy, N); vec3 r2 = cross(N, dpx);
  float det = dot(dpx, r1);
  vec3 g = sign(det) * (dhx * r1 + dhy * r2);
  return normalize(abs(det) * N - g);
}
`

/** `#include <normal_fragment_maps>` の後: 模様・粗さ・粒の凹凸 */
const F_PATTERN = /* glsl */ `
{
  float code = floor(vPart.z + 0.001);
  float kind = vInst.y;            // 0 スナガニ、1 ヤドカリ、2 イワガニ
  float seed = vInst.x;
  float wet = vInst.z;
  vec3 Vv = normalize(vViewPosition);
  vec3 base = diffuseColor.rgb;
  vec3 c = base;
  float rough = vPart.x;
  float bumpH = 0.0;
  // 粒が画素より小さくなったら凹凸を消す（ちらつき止め）
  float fw = length(fwidth(vObj));
  if (code < 0.5) {
    // 指節など
    c *= 0.94 + 0.12 * islVnoise(vObj.xy * 9.0 + seed * 13.0);
  } else if (code < 1.5) {
    // 甲
    vec2 q = vObj.xz;
    float top = smoothstep(-0.03, 0.07, vObj.y);
    float n3 = islVnoise(q * 4.0 + seed * 7.0);
    float fine = islVnoise(q * 58.0 + vec2(vObj.y * 31.0, seed * 3.0));
    float fade = 1.0 - smoothstep(0.004, 0.014, fw);
    if (kind < 0.5) {
      // 3〜6 mm の 3 色の斑点（暗褐・灰・クリーム）
      float n1 = islVnoise(q * 17.0 + seed * 41.0);
      float n2 = islVnoise(q * 12.0 + vec2(17.3, 5.1) + seed * 23.0);
      float n4 = islVnoise(q * 21.0 + vec2(3.7, 29.1) + seed * 11.0);
      float dark = smoothstep(0.63, 0.71, n1);
      float pale = smoothstep(0.62, 0.70, n2) * (1.0 - dark);
      float grey = smoothstep(0.66, 0.74, n4) * (1.0 - dark) * (1.0 - pale);
      c = base * (0.9 + 0.22 * n3);
      c = mix(c, base * vec3(0.40, 0.34, 0.28), dark * top * 0.9);
      c = mix(c, vec3(dot(base, vec3(0.33))) * 0.78, grey * top * 0.7);
      c = mix(c, min(base * vec3(1.42, 1.40, 1.32), vec3(0.92)), pale * top * 0.85);
      c *= 0.92 + 0.16 * fine;
      // 腹側は白っぽい
      c = mix(c, min(base * vec3(1.5, 1.5, 1.45), vec3(0.85)), (1.0 - top) * 0.65);
      bumpH = (fine - 0.5) * 0.00026 * fade * top;
    } else if (kind < 1.5) {
      // オカヤドカリの頭胸甲: 無地に近い
      c = base * (0.86 + 0.24 * n3) * (0.94 + 0.12 * fine);
      bumpH = (fine - 0.5) * 0.00015 * fade;
    } else {
      // イワガニ: 暗いオリーブに赤の斑、平たく細かい横じわ
      float n1 = islVnoise(q * 9.0 + seed * 19.0);
      float n2 = islVnoise(q * 23.0 + seed * 5.0);
      float red = smoothstep(0.45, 0.75, n1) * 0.8 + 0.2 * n2;
      c = mix(base, base * vec3(1.9, 0.75, 0.55), red * top);
      c *= 0.85 + 0.3 * n2;
      float ridge = 0.5 + 0.5 * sin(q.y * 140.0 + n2 * 4.0);
      c = mix(c, base * vec3(1.6, 1.5, 1.2), (1.0 - top) * 0.6);
      bumpH = (ridge - 0.5) * 0.00018 * fade * top;
    }
  } else if (code < 2.5) {
    // 脚の節: 帯、刃の上下の縁の毛（暗い）。断面は 4 角形（|y| ≤ 0.71、±y の面が刃の縁）
    float t = vObj.x;
    float edge = smoothstep(0.38, 0.68, abs(vObj.y));
    float n = islVnoise(vec2(t * 7.0, vObj.y * 3.0) + seed * 17.0);
    if (kind < 0.5) {
      float band = smoothstep(0.18, 0.32, abs(fract(t * 1.4 + seed * 3.7) - 0.5));
      c = base * mix(0.8, 1.04, band) * (0.92 + 0.14 * n);
      c *= mix(1.0, 0.5, edge);
    } else if (kind < 1.5) {
      c = base * (0.88 + 0.2 * n);
      c *= mix(1.0, 0.72, edge);
    } else {
      float band = smoothstep(0.2, 0.35, abs(fract(t * 1.8 + seed * 2.1) - 0.5));
      c = base * mix(0.7, 1.15, band) * (0.85 + 0.3 * n);
    }
    float ndv = abs(dot(normal, Vv));
    c *= mix(kind < 0.5 ? 0.62 : 0.8, 1.0, smoothstep(0.05, 0.5, ndv));
  } else if (code < 3.5) {
    // はさみ: 粒、先はピンク紫（頂点色）
    float g = islVnoise(vObj.xy * 64.0 + seed * 9.0);
    c = base * (0.93 + 0.12 * g);
    float fade = 1.0 - smoothstep(0.004, 0.014, fw);
    bumpH = (g - 0.5) * 0.00014 * fade;
  } else if (code < 4.5) {
    // 角膜: 暗い灰、真ん中の明るい帯、粗さ 0.25
    float band = smoothstep(0.035, 0.0, abs(vCUv.x - 0.63));
    c = mix(vec3(0.05, 0.05, 0.055), vec3(0.42, 0.40, 0.34), band * (kind < 0.5 ? 1.0 : 0.25));
    float facet = islVnoise(vObj.xy * 90.0);
    c *= 0.85 + 0.3 * facet;
    rough = 0.25;
  } else if (code < 5.5) {
    // 眼柄
    c = base * (0.95 + 0.1 * islVnoise(vObj.xz * 20.0 + seed));
  } else if (code < 6.5) {
    // 角（2 節の暗褐色）
    c = base * (vObj.x > 1.08 ? 0.75 : 1.0);
  } else if (code > 9.5) {
    // ヤドカリの殻（使い古しで模様が薄い）。u = 殻口の周りの角度、v = 巻きの数
    float sh = floor(code) - 10.0;
    float u = vCUv.x;
    float v = vCUv.y;
    float n = islVnoise(vec2(u * 14.0, v * 6.0) + seed * 9.0);
    float n2 = islVnoise(vec2(u * 40.0, v * 18.0) + seed * 3.0);
    if (sh < 0.5) {
      // サザエ: 緑がかった褐色、螺肋、白い斑
      float cord = 0.5 + 0.5 * sin(u * 6.2832 * 11.0);
      c = mix(vec3(0.16, 0.14, 0.09), vec3(0.36, 0.33, 0.25), n);
      c *= mix(0.82, 1.05, cord);
      c = mix(c, vec3(0.55, 0.52, 0.45), smoothstep(0.72, 0.8, n2) * 0.6);
    } else if (sh < 1.5) {
      // アマオブネ: 黒地に白の稲妻模様
      float zig = abs(fract(v * 5.0 + 0.18 * abs(fract(u * 9.0) - 0.5) * 2.0) - 0.5) * 2.0;
      c = mix(vec3(0.025, 0.025, 0.028), vec3(0.62, 0.6, 0.55), smoothstep(0.55, 0.7, zig) * (0.6 + 0.4 * n));
    } else {
      // タマガイ: 淡い褐色、縫合の近くに帯
      float bandT = smoothstep(0.12, 0.0, abs(fract(v) - 0.2));
      c = mix(vec3(0.52, 0.42, 0.30), vec3(0.66, 0.58, 0.46), n);
      c = mix(c, vec3(0.3, 0.2, 0.13), bandT * 0.6);
    }
    // 殻口の唇・内側は磁器色
    float lip = fract(vPart.z) * 2.5;
    c = mix(c, vec3(0.62, 0.55, 0.50), clamp(lip, 0.0, 1.0));
    if (!gl_FrontFacing) c = vec3(0.6, 0.5, 0.45);
    c *= 0.9 + 0.2 * n2;
    rough = 0.55 + 0.15 * n2;
  }
  c *= mix(1.0, 0.72, wet);
  diffuseColor.rgb = c;
  roughnessFactor = mix(rough, 0.25, wet);
  if (bumpH != 0.0) normal = crabBump(-vViewPosition, normal, bumpH);
}
`

/** `#include <lights_physical_pars_fragment>` の後（lightHook の後）: 回り込みと薄い所の透光 */
const F_DIRECT = /* glsl */ `
void crabRE_Direct(const in IncidentLight L0, const in vec3 P, const in vec3 N, const in vec3 V, const in vec3 Ncc, const in PhysicalMaterial m, inout ReflectedLight r){
  islRE_Direct(L0, P, N, V, Ncc, m, r);
  float thin = vPart.w;
  float ndl = dot(N, L0.direction);
  vec3 lc = L0.color * vIslSunCloud;
  float wrapT = saturate((ndl + 0.4) / 1.4) - saturate(ndl);
  r.directDiffuse += lc * BRDF_Lambert(m.diffuseColor) * wrapT * thin;
  float back = saturate(-ndl);
  float fwd = pow(saturate(dot(V, -L0.direction)), 3.0);
  r.directDiffuse += lc * m.diffuseColor * vec3(1.0, 0.75, 0.5) * 0.2 * thin * (0.35 * back + 0.65 * fwd);
}
#undef RE_Direct
#define RE_Direct crabRE_Direct
`

/** `#include <lights_fragment_maps>` の後（skyVis の後）: AO */
const F_AO = /* glsl */ `
{
  float crabAo = vPart.y;
  irradiance *= crabAo; iblIrradiance *= crabAo;
#if defined( RE_IndirectSpecular )
  radiance *= mix(1.0, crabAo, 0.6);
#endif
}
`

export function makeCrabMaterial(tier: QualityTier): MeshStandardMaterial {
  const m = new MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0, side: DoubleSide })
  m.name = 'crabs/body'
  return patchMaterial(m, {
    key: 'crabs/body',
    tier,
    features: ['noise', 'worldPos', 'srgbVertexColor', 'cloudShadow', 'lightHook', 'skyVis'],
    inject: [
      { stage: 'vertex', anchor: '#include <common>', where: 'after', code: V_COMMON, label: 'crabs/vcommon' },
      { stage: 'vertex', anchor: '#include <begin_vertex>', where: 'after', code: V_BEGIN, label: 'crabs/begin' },
      { stage: 'fragment', anchor: '#include <common>', where: 'after', code: F_COMMON, label: 'crabs/fcommon' },
      { stage: 'fragment', anchor: '#include <normal_fragment_maps>', where: 'after', code: F_PATTERN, label: 'crabs/pattern' },
      { stage: 'fragment', anchor: '#include <lights_physical_pars_fragment>', where: 'after', code: F_DIRECT, label: 'crabs/direct' },
      { stage: 'fragment', anchor: '#include <lights_fragment_maps>', where: 'after', code: F_AO, label: 'crabs/ao' },
    ],
  })
}

// ---------------------------------------------------------------- 痕跡（乗算）

const TRACE_VERT = /* glsl */ `
#include <common>
attribute vec3 aTan;
attribute vec4 aRect;      // 図版の中の範囲 (u0, v0, du, dv)
attribute vec2 aTile;      // (u = 長さ方向の繰り返しの座標, v = 0..1)
attribute float aStrength;
varying vec3 vN;
varying vec3 vT;
varying vec4 vRect;
varying vec2 vTile;
varying float vStrength;
void main(){
  vN = normal;
  vT = aTan;
  vRect = aRect;
  vTile = aTile;
  vStrength = aStrength;
  #include <begin_vertex>
  #include <project_vertex>
}
`

const TRACE_FRAG = /* glsl */ `
#include <common>
uniform sampler2D uAtlas;
uniform vec3 uSun;
varying vec3 vN;
varying vec3 vT;
varying vec4 vRect;
varying vec2 vTile;
varying float vStrength;
void main(){
  vec2 local = vec2(fract(vTile.x), clamp(vTile.y, 0.0, 1.0));
  vec2 uv = vRect.xy + local * vRect.zw;
  vec2 uvc = vRect.xy + vTile * vRect.zw;   // 繰り返しの継ぎ目でミップが飛ばないよう、微分は連続の座標で取る
  vec4 t = textureGrad(uAtlas, uv, dFdx(uvc), dFdy(uvc));
  vec3 N = normalize(vN);
  vec3 T = normalize(vT - N * dot(vT, N));
  vec3 B = cross(N, T);
  vec2 nxy = t.rg * 2.0 - 1.0;
  vec3 nT = vec3(nxy, sqrt(max(0.0, 1.0 - dot(nxy, nxy))));
  vec3 nW = normalize(T * nT.x + B * nT.y + N * nT.z);
  float flat0 = max(dot(N, uSun), 0.2);
  float relief = clamp(dot(nW, uSun) / flat0, 0.55, 1.0);
  // 雲の影の中では凹凸の陰が弱い
  relief = mix(1.0, relief, mix(0.35, 1.0, vIslSunCloud));
  float m = relief * mix(1.0, t.b, 1.0);
  m = mix(1.0, m, t.a * vStrength);
  gl_FragColor = vec4(vec3(m), 1.0);
}
`

export function makeTraceMaterial(tier: QualityTier, atlas: Texture): ShaderMaterial {
  const m = new ShaderMaterial({
    vertexShader: TRACE_VERT,
    fragmentShader: TRACE_FRAG,
    uniforms: {
      uAtlas: { value: atlas },
      uSun: { value: new Vector3(SUN_DIR[0], SUN_DIR[1], SUN_DIR[2]).normalize() },
    },
    blending: MultiplyBlending,
    premultipliedAlpha: true,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    side: DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -2,
    toneMapped: false,
    fog: false,
  })
  m.name = 'crabs/traces'
  return patchMaterial(m, { key: 'crabs/traces', tier, features: ['cloudShadow'] })
}

// ---------------------------------------------------------------- 脚の影（乗算、動く）

const LEG_SHADOW_VERT = /* glsl */ `
#include <common>
attribute vec3 aShade;   // (横の座標 −1..1, 濃さ 0..1, ぼけ 0..1)
varying vec3 vShade;
void main(){
  vShade = aShade;
  #include <begin_vertex>
  #include <project_vertex>
}
`

const LEG_SHADOW_FRAG = /* glsl */ `
#include <common>
varying vec3 vShade;
void main(){
  float s = abs(vShade.x);
  float soft = mix(0.35, 1.0, vShade.z);
  float f = 1.0 - smoothstep(1.0 - soft, 1.0, s);
  float m = 1.0 - vShade.y * f * vIslSunCloud;
  gl_FragColor = vec4(vec3(m), 1.0);
}
`

export function makeLegShadowMaterial(tier: QualityTier): ShaderMaterial {
  const m = new ShaderMaterial({
    vertexShader: LEG_SHADOW_VERT,
    fragmentShader: LEG_SHADOW_FRAG,
    blending: MultiplyBlending,
    premultipliedAlpha: true,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    side: DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -3,
    toneMapped: false,
    fog: false,
  })
  m.name = 'crabs/legShadows'
  return patchMaterial(m, { key: m.name, tier, features: ['cloudShadow'] })
}
