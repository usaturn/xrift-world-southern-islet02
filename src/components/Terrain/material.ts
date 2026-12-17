/**
 * 地形の材質（Spec §5.D）。D が書く。1 回の描画で浜・水中・岬の岩・浸食崖・植生の下の地面を塗る。
 *
 * - MeshPhysicalMaterial + patchMaterial。feature: noise・coast・swash・wind・triplanar・underwater・foam・
 *   cloudShadow・lightHook・skyVis・sand・rock・worldPos。ISL_FAR_SHADOW（動的な影の箱の外の遠くの影）。
 * - 砂の色・粗さ・濡れ・水膜・水深は sand.glsl の islGround（G の砂のスカートと同じ式）。
 * - 法線: 砂の細部（風紋の基底の接線空間）を地形の法線に載せ、濡れで弱める（×(1 − 0.6·wet)）。水中の砂紋と
 *   風下の盛り上がりは高さの勾配で足す。岬の岩（OUTCROP の周り、傾き 25° 以上）と浸食崖（傾き 35° 以上）は
 *   三方向投影。
 * - 水膜: high は clearcoat（`<lights_physical_fragment>` の後で clearcoat = film、F0 0.02、粗さ 0.30 → 0.05）。
 *   low は clearcoat を使わず、粗さを 0.15 へ寄せる。
 * - 水中: 鏡面反射を消し（水面が受け持つ）、光を当てた後に islUnderwater で吸収と散乱を掛ける。
 * - 配列テクスチャ: MaterialArrays を渡せば色・法線・ARM を共有の uniform（sand.glsl の SAND_UNIFORMS）に入れる。
 *   法線の配列だけを渡された場合（A の Terrain/index.tsx の呼び方）は、色・ARM がまだ入っていなければ代わりを使う
 *   （fallbackArrays.ts）。
 */
import { MeshPhysicalMaterial, type DataArrayTexture } from 'three'
import { bindSandArrays, SAND_UNIFORMS } from '../../world/glsl/sand.glsl'
import { OUTCROP } from '../../world/layout/core'
import type { QualityTier } from '../../world/quality'
import { patchMaterial } from '../../world/shaderPatch'
import type { MaterialArrays } from '../../world/textureArrays'
import { makeFallbackArrays, type FallbackArrays } from './sand/fallbackArrays'
import { acquireGroundMask } from './sand/groundMaskUse'

function f(v: number): string {
  const s = String(v)
  return /[.e]/.test(s) ? s : `${s}.0`
}

const VERTEX_DECL = /* glsl */ `
attribute vec3 aCoast;
varying vec3 vIslCoast;
`
const VERTEX_MAIN = /* glsl */ `
vIslCoast = aCoast;
`

const FRAGMENT_DECL = /* glsl */ `
varying vec3 vIslCoast;
float islFilm = 0.0;
float islZW = 0.0;
vec3 islNW = vec3(0.0, 1.0, 0.0);
`

/** `#include <normal_fragment_maps>` の後: 色・粗さ・法線を決める */
const FRAGMENT_MAIN = /* glsl */ `
{
  vec3 P = vIslWorldPos;
  vec3 nG = islViewToWorldN(normal);
  IslGround g = islGround(P, vIslCoast);
  vec3 alb = g.alb;
  float rough = g.rough;
  float film = g.film;

  // 砂の細部の法線（風紋の基底 T・B と地形の法線 nG の接線空間）。濡れると弱まる
  float k = ISL_NSTR * (1.0 - 0.6 * g.wet);
  vec3 tn = normalize(vec3(g.tn.xy * k, g.tn.z));
  vec3 T3 = vec3(ISL_RIP_T.x, 0.0, ISL_RIP_T.y);
  vec3 Tp = normalize(T3 - nG * dot(T3, nG));
  vec3 Bp = cross(nG, Tp);
  vec3 nW = normalize(tn.x * Tp + tn.y * Bp + tn.z * nG - vec3(g.grad.x, 0.0, g.grad.y));

  // 岬の岩（OUTCROP の周りの急な面）
  float rockM = (1.0 - smoothstep(ISL_OC_R - 2.5, ISL_OC_R + 1.5, length(P.xz - ISL_OC)));
  if (rockM > 0.0) rockM *= 1.0 - smoothstep(0.84, 0.91, nG.y + 0.05 * islFbm(P.xz * 0.6 + 2.0, 2));
  if (rockM > 0.001) {
    vec4 rc = islTriSample(uSandColor, ISL_LR, P, nG, 1.8);
    float ao = islTriSample(uSandArm, ISL_LR, P, nG, 1.8).r;
    float rr;
    vec3 ra = islRockAlbedo(P, nG, islLum(rc.rgb) / ISL_LUM_ROCK, rr) * mix(1.0, ao, 0.5);
    vec3 rn = islTriNormal(uSandNormal, ISL_LR, P, nG, 1.8, 1.0);
    alb = mix(alb, ra, rockM);
    rough = mix(rough, rr, rockM);
    nW = normalize(mix(nW, rn, rockM));
    film *= 1.0 - rockM;
  }
  // 浸食崖の面（腐植の土。rock の法線を 0.6 倍）
  float th = atan(P.z, P.x);
  float scM = smoothstep(-0.93, -0.77, th) * (1.0 - smoothstep(-0.18, -0.02, th))
            * (1.0 - smoothstep(0.78, 0.86, nG.y)) * smoothstep(12.5, 13.5, vIslCoast.z) * (1.0 - smoothstep(17.0, 18.0, vIslCoast.z));
  if (scM > 0.001) {
    float sl = islLum(islTriSample(uSandColor, ISL_LR, P, nG, 1.8).rgb) / ISL_LUM_ROCK;
    vec3 soil = vec3(0.20, 0.16, 0.11) * clamp(mix(1.0, sl, 0.5), 0.5, 1.5) * (1.0 + 0.12 * islFbm(P.xz * 1.3 + P.y, 2));
    vec3 sn = islTriNormal(uSandNormal, ISL_LR, P, nG, 1.8, 0.6);
    alb = mix(alb, soil, scM);
    rough = mix(rough, 0.92, scM);
    nW = normalize(mix(nW, sn, scM));
  }

#ifndef USE_CLEARCOAT
  rough = mix(rough, 0.15, film);   // low: 水膜は粗さだけで表す
#endif
  diffuseColor.rgb = alb;
  roughnessFactor = rough;
  normal = islWorldToViewN(nW);
  islFilm = film;
  islZW = g.zW;
  islNW = nW;
}
`

/** `#include <lights_physical_fragment>` の後: 水膜の clearcoat */
const FRAGMENT_CLEARCOAT = /* glsl */ `
#ifdef USE_CLEARCOAT
  material.clearcoat = islFilm;
  material.clearcoatRoughness = min(max(mix(0.30, 0.05, islFilm), 0.0525) + geometryRoughness, 1.0);
  material.clearcoatF0 = vec3(0.02);
#endif
`

/** `#include <lights_fragment_end>` の後: 水の下では鏡面反射を消す（水面が受け持つ） */
const FRAGMENT_SPEC = /* glsl */ `
{
  float islDry = 1.0 - smoothstep(0.0, 0.05, islZW);
  reflectedLight.directSpecular *= islDry;
  reflectedLight.indirectSpecular *= islDry;
}
`

/** `#include <tonemapping_fragment>` の前: 水中の吸収と散乱 */
const FRAGMENT_UNDERWATER = /* glsl */ `
gl_FragColor.rgb = islUnderwater(gl_FragColor.rgb, vIslWorldPos, islNW, islZW, vec2(0.0));
`

function isArrays(a: MaterialArrays | DataArrayTexture): a is MaterialArrays {
  return !(a as DataArrayTexture).isDataArrayTexture
}

/**
 * 地形の材質を作る。arrays は MaterialArrays（推奨）か、法線の配列だけ（互換。色と ARM は代わりを使う）。
 * 材質の dispose で地面のマスクと代わりの配列を返す。
 */
export function makeTerrainMaterial(tier: QualityTier, arrays: MaterialArrays | DataArrayTexture, _layer?: number): MeshPhysicalMaterial {
  let fallback: FallbackArrays | null = null
  if (isArrays(arrays)) {
    bindSandArrays({ color: arrays.color, normal: arrays.normal, arm: arrays.arm })
  } else {
    bindSandArrays({ normal: arrays })
    if (!SAND_UNIFORMS.uSandColor.value || !SAND_UNIFORMS.uSandArm.value) {
      fallback = makeFallbackArrays(tier)
      bindSandArrays({ color: fallback.color, arm: fallback.arm })
    }
  }
  const releaseMask = acquireGroundMask(tier)

  const high = tier === 'high'
  const m = new MeshPhysicalMaterial({
    color: 0xffffff,
    roughness: 0.9,
    metalness: 0,
    clearcoat: high ? 1 : 0,
    clearcoatRoughness: 0.3,
  })
  m.name = 'terrain'
  m.addEventListener('dispose', () => {
    releaseMask()
    if (fallback) {
      const fb = fallback
      fallback = null
      if (SAND_UNIFORMS.uSandColor.value === fb.color) bindSandArrays({ color: null })
      if (SAND_UNIFORMS.uSandArm.value === fb.arm) bindSandArrays({ arm: null })
      fb.dispose()
    }
  })

  const defines: Record<string, string> = {
    ISL_FAR_SHADOW: '',
    ISL_GROUND_NORMAL: '',
    ISL_SAND_FX: '',
    ISL_NSTR: high ? '1.0' : '0.7',
    ISL_OC: `vec2(${f(OUTCROP.x)}, ${f(OUTCROP.z)})`,
    ISL_OC_R: f(OUTCROP.r),
  }
  if (high) {
    defines.ISL_STOCH = ''
    defines.ISL_GRAINS = ''
  }
  return patchMaterial(m, {
    key: 'terrain',
    tier,
    features: [
      'noise',
      'worldPos',
      'coast',
      'swash',
      'wind',
      'triplanar',
      'cloudShadow',
      'underwater',
      'foam',
      'sand',
      'rock',
      'lightHook',
      'skyVis',
    ],
    defines,
    inject: [
      { stage: 'vertex', anchor: '#include <common>', where: 'after', code: VERTEX_DECL, label: 'terrain/vdecl' },
      { stage: 'vertex', anchor: '#include <begin_vertex>', where: 'after', code: VERTEX_MAIN, label: 'terrain/coast' },
      { stage: 'fragment', anchor: '#include <common>', where: 'after', code: FRAGMENT_DECL, label: 'terrain/fdecl' },
      { stage: 'fragment', anchor: '#include <normal_fragment_maps>', where: 'after', code: FRAGMENT_MAIN, label: 'terrain/ground' },
      { stage: 'fragment', anchor: '#include <lights_physical_fragment>', where: 'after', code: FRAGMENT_CLEARCOAT, label: 'terrain/film' },
      { stage: 'fragment', anchor: '#include <lights_fragment_end>', where: 'after', code: FRAGMENT_SPEC, label: 'terrain/spec' },
      { stage: 'fragment', anchor: '#include <tonemapping_fragment>', where: 'before', code: FRAGMENT_UNDERWATER, label: 'terrain/underwater' },
    ],
  })
}
