/**
 * 植物の材質（Spec §5.H）。頂点色（sRGB の Uint8）、`foliage` の透光、共有の突風 islGust による風。
 *
 * 風（aSway: x = 曲げの重み、y = はためきの重み、z = 位相）:
 * - 全体の揺れ: 風下の向きへ VEG_SWAY m × 曲げの重み。InstancedMesh ではインスタンスの回転・拡大を戻した向きで足す
 *   （世界での変位が m になる）。VEG_WORLD の材質（世界座標で 1 つにまとめた形）は頂点の位置で突風を引く。
 * - はためき: 属性の normal の向きへ VEG_FLUT × はためきの重み（MeshDepthMaterial にも同じ式を入れる）。
 * - ω は quantizeOmega で丸めて #define で渡す（uTime が 3600 s で戻るときに継ぎ目が出ない）。
 */
import { Color, DoubleSide, MeshStandardMaterial, type MeshDepthMaterial } from 'three'
import { quantizeOmega } from '../../world/clock'
import type { QualityTier } from '../../world/quality'
import { makeDepthMaterial, patchMaterial, type Injection } from '../../world/shaderPatch'

const OMEGA: Record<string, number> = { W_VSWAY: 1.6, W_VSWAY2: 2.9, W_VFLUT: 7.3 }
const OMEGA_DEFINES: Record<string, string> = Object.fromEntries(Object.entries(OMEGA).map(([k, w]) => [k, quantizeOmega(w).toFixed(6)]))

const PARS = /* glsl */ `
attribute vec3 aSway;
`

const WIND = /* glsl */ `
{
#ifdef VEG_WORLD
  vec2 vegB = (modelMatrix * vec4(transformed, 1.0)).xz;
  vec3 vegL = vec3(uWindDir.x, 0.0, uWindDir.y);
#else
#ifdef USE_INSTANCING
  mat4 vegM4 = modelMatrix * instanceMatrix;
#else
  mat4 vegM4 = modelMatrix;
#endif
  vec2 vegB = vegM4[3].xz;
  mat3 vegM = mat3(vegM4);
  vec3 vegW = vec3(uWindDir.x, 0.0, uWindDir.y);
  vec3 vegS2 = max(vec3(dot(vegM[0], vegM[0]), dot(vegM[1], vegM[1]), dot(vegM[2], vegM[2])), vec3(1e-6));
  vec3 vegL = (vegW * vegM) / vegS2;
#endif
  float vegG = islGust(vegB);
  float vegPh = fract(dot(vegB, vec2(0.1373, 0.2711))) * 6.2832;
  float vegS = VEG_SWAY * (0.6 * vegG + 0.45 * sin(W_VSWAY * uTime + vegPh) + 0.2 * sin(W_VSWAY2 * uTime + vegPh * 1.7));
  transformed += vegL * (vegS * aSway.x);
  float vegF = sin(W_VFLUT * uTime + aSway.z * 6.2832 + vegPh) * VEG_FLUT * (0.35 + 0.65 * vegG);
  transformed += normal * (vegF * aSway.y);
}
`

export interface FoliageOpts {
  key: string
  tier: QualityTier
  roughness: number
  sway: number
  flutter: number
  trans: Color
  transStrength: number
  world?: boolean
  shadow?: boolean
}

export interface FoliageMat {
  mat: MeshStandardMaterial
  depth: MeshDepthMaterial | null
}

function injections(): Injection[] {
  return [
    { stage: 'vertex', anchor: '#include <common>', where: 'after', code: PARS, label: 'veg-pars' },
    { stage: 'vertex', anchor: '#include <begin_vertex>', where: 'after', code: WIND, label: 'veg-wind' },
  ]
}

export function makeFoliage(o: FoliageOpts): FoliageMat {
  const defines: Record<string, string | number> = {
    ...OMEGA_DEFINES,
    VEG_SWAY: o.sway.toFixed(4),
    VEG_FLUT: o.flutter.toFixed(4),
  }
  if (o.world) defines.VEG_WORLD = ''
  const mat = new MeshStandardMaterial({ vertexColors: true, roughness: o.roughness, metalness: 0, side: DoubleSide })
  patchMaterial(mat, {
    key: `veg/${o.key}`,
    tier: o.tier,
    features: ['wind', 'srgbVertexColor', 'foliage'],
    defines,
    uniforms: { uTransColor: { value: o.trans }, uTransStrength: { value: o.transStrength } },
    inject: injections(),
  })
  const depth = o.shadow ? makeDepthMaterial(`veg/${o.key}`, { features: ['wind'], inject: injections(), defines }) : null
  if (depth) depth.side = DoubleSide
  return { mat, depth }
}
