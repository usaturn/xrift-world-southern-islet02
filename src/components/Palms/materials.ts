/**
 * ヤシの材質（Spec §5.E）。全段・全ヤシで同じ材質を共有する（program は幹・葉・影 2 つ・代理）。
 *
 * - 幹と樹冠（MeshStandardMaterial）: bark の color・normal・arm（roughnessMap。AO は同じ arm の R を自分の差し込みで
 *   読み、間接光だけに掛ける。sampler は bark 3 枚）。部位（aTrunk.z）で頂点色だけの面（根・繊維・実・果梗・小穂）に
 *   切り替え、法線の摂動を外す。葉痕の環は断片で作る高さ（溝で最大 28 % 暗く、法線を摂動、遠くで弱める）。
 * - 葉（MeshPhysicalMaterial）: 粗さ 0.4、specularIntensity 0.5、両面、葉片の DataTexture、`foliage` の透光、
 *   alphaToCoverage（遠くの葉片を画面で半幅 0.6 px 以上に広げ、alpha = 本来の幅 / 広げた幅）、裏面は少し明るく黄色く。
 * - 影: makeDepthMaterial('palms/frond' と 'palms/frond-trunk')に同じ風を入れる（葉と幹で map・alphaTest が違い
 *   program が分かれるので 2 つ）。
 * - 代理: low ティアの影だけのメッシュの本描画（頂点で画面の外へ出す）と、遠くの影の代理（レイヤー 20）。
 */
import {
  ClampToEdgeWrapping,
  Color,
  DataTexture,
  DoubleSide,
  LinearFilter,
  LinearMipmapLinearFilter,
  MeshBasicMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  RGBAFormat,
  SRGBColorSpace,
  UnsignedByteType,
  Vector2,
  type IUniform,
  type MeshDepthMaterial,
  type Texture,
  type WebGLRenderer,
} from 'three'
import { quantizeOmega } from '../../world/clock'
import { SEED } from '../../world/constants'
import type { QualityTier } from '../../world/quality'
import { stream } from '../../world/rng'
import { makeDepthMaterial, patchMaterial, type Injection } from '../../world/shaderPatch'

/** 風の角振動数（quantizeOmega で丸めて #define で渡す） */
const OMEGA: Record<string, number> = {
  W_SWAY: 1.39,
  W_SWAY2: 2.27,
  W_SIDE: 1.07,
  W_FLAP: 2.75,
  W_FLAP2: 1.7,
  W_FLICK: 14.0,
}

export const WIND_DEFINES: Record<string, string> = Object.fromEntries(
  Object.entries(OMEGA).map(([k, w]) => [k, quantizeOmega(w).toFixed(6)]),
)

/** Spec §5.E の風（aWind・aFrond の詰め方に合わせて読む）。nrm には属性の normal を渡す */
const WIND_PARS = /* glsl */ `
attribute vec4 aWind;    // s, u, 葉の位相, 葉片の位相（0..1）
attribute vec4 aFrond;   // 葉の向き x, z, 硬さ / 2, H / 20
vec3 palmWind(vec3 pos, vec3 nrm, vec2 base){
  float ph = fract(dot(base, vec2(0.1373, 0.2711))) * 6.2832;
  float g = islGust(base + pos.xz);
  float H = aFrond.w * 20.0;
  float hN = clamp(pos.y / max(H, 0.001), 0.0, 1.2);
  float bend = hN * hN * H;
  float sway = (g - 0.4 * uWindStrength) * 0.035 + uWindStrength * 0.012 * sin(W_SWAY * uTime + ph) + 0.006 * sin(W_SWAY2 * uTime + ph * 1.7);
  vec2 wd = uWindDir;
  vec2 pe = vec2(-wd.y, wd.x);
  float L0 = length(pos);
  pos.xz += (wd * sway + pe * 0.006 * uWindStrength * sin(W_SIDE * uTime + ph * 2.3)) * bend;
  pos *= L0 / max(length(pos), 1e-4);                 // 長さを保つ曲げ（Sousa）
  float s = aWind.x;
  float u = aWind.y;
  float s2 = s * s;
  float stiff = aFrond.z * 2.0;
  float fPh = aWind.z * 6.2832;
  float lPh = aWind.w * 6.2832;
  float up = max(0.0, -dot(aFrond.xy, wd));
  float flap = sin(W_FLAP * uTime + fPh - s * 1.8) * (0.10 + 0.30 * g);
  pos.y += s2 * stiff * (flap + up * g * 0.45);
  pos.xz += wd * s2 * stiff * g * (0.33 + 0.25 * sin(W_FLAP2 * uTime + fPh));   // 平均の 40 % はジオメトリに焼いてある
  float flick = sin(W_FLICK * uTime + lPh + s * 5.0) * (0.015 + 0.05 * g);
  return pos + nrm * u * u * flick;
}
`

const WIND_VERTEX = /* glsl */ `
{
#ifdef USE_BATCHING
  vec2 palmB = (modelMatrix * batchingMatrix)[3].xz;
#else
  vec2 palmB = modelMatrix[3].xz;
#endif
  transformed = palmWind(transformed, normal, palmB);
}
`

/** 遠くの葉片・葉軸を画面で半幅 0.6 px 以上に広げる（約 8 ALU） */
const WIDEN_VERTEX = /* glsl */ `
vPalmAlpha = 1.0;
{
  float palmHw = aLat.w * 0.5;
  if (palmHw > 0.0) {
#ifdef USE_BATCHING
    vec4 palmVp = modelViewMatrix * batchingMatrix * vec4(transformed, 1.0);
#else
    vec4 palmVp = modelViewMatrix * vec4(transformed, 1.0);
#endif
    float palmWant = 0.6 * uPalmPix * max(-palmVp.z, 0.0);
    if (palmWant > palmHw) {
      transformed += aLat.xyz * (palmWant - palmHw);
      vPalmAlpha = palmHw / palmWant;
    }
  }
}
`

const AO_LEAF = /* glsl */ `
{
  float palmAo = vColor.a;
  reflectedLight.indirectDiffuse *= palmAo;
  reflectedLight.indirectSpecular *= mix(1.0, palmAo, 0.7);
}
`

const TRUNK_PARS_FRAG = /* glsl */ `
varying vec3 vPalmTrunk;
// 葉痕の環: 細い暗い溝。少し波打ち、傾く（三日月形の痕）
float palmRingH(float u, float rc){
  float c = rc + 0.08 * sin(u * 6.2832 + floor(rc) * 2.4) + 0.03 * sin(u * 18.85 + floor(rc));
  float f = fract(c);
  float d = min(f, 1.0 - f);
  return -(1.0 - smoothstep(0.0, 0.09, d)) + 0.25 * sin(f * 3.1416);
}
float palmPartRough(float p){
  return p < 1.5 ? 0.85 : p < 2.5 ? 0.93 : p < 3.5 ? 0.42 : p < 4.5 ? 0.7 : 0.78;
}
`

const TRUNK_COLOR = /* glsl */ `
float palmPart = floor(vPalmTrunk.z + 0.5);
float palmBark = 1.0 - step(0.5, palmPart);
float palmFar = 1.0 - smoothstep(9.0, 26.0, length(vViewPosition));
{
  float palmDetail = 1.0;
  if (palmPart > 1.5 && palmPart < 2.5) {
    // 葉鞘の繊維（交差する斜めの繊維と、ほつれ）
    vec2 fu = vMapUv * vec2(26.0, 7.0);
    float n1 = islVnoise(fu * vec2(1.0, 0.25) + vec2(0.0, fu.x * 0.6));
    float fa = abs(fract(fu.x + fu.y * 0.55 + n1 * 0.6) - 0.5) * 2.0;
    float fb = abs(fract(fu.x - fu.y * 0.55 + n1 * 0.8 + 0.37) - 0.5) * 2.0;
    float fib = max(smoothstep(0.55, 0.95, fa), smoothstep(0.6, 0.98, fb));
    palmDetail = mix(0.5, 1.25, fib) * (0.8 + 0.35 * islVnoise(fu * 3.1));
  } else if (palmPart > 0.5 && palmPart < 1.5) {
    palmDetail = 0.85 + 0.3 * islVnoise(vMapUv * vec2(3.0, 40.0));
  } else if (palmPart > 2.5 && palmPart < 3.5) {
    palmDetail = 0.9 + 0.12 * islVnoise(vMapUv * vec2(24.0, 5.0)) + 0.06 * smoothstep(0.85, 1.0, vMapUv.y);
  }
  vec3 palmCol = diffuse * vColor.rgb * palmDetail;
  diffuseColor.rgb = mix(palmCol, diffuseColor.rgb, palmBark);
  diffuseColor.rgb *= mix(1.0, vColor.a, 0.45 * (1.0 - palmBark));
  float palmRh = palmRingH(vMapUv.x, vPalmTrunk.x);
  diffuseColor.rgb *= 1.0 + 0.28 * min(palmRh, 0.0) * vPalmTrunk.y * palmBark * mix(0.45, 1.0, palmFar);
}
`

const TRUNK_ROUGH = /* glsl */ `
roughnessFactor = mix(palmPartRough(palmPart), roughnessFactor, palmBark);
`

const TRUNK_NORMAL = /* glsl */ `
{
  float palmH = palmRingH(vMapUv.x, vPalmTrunk.x) * vPalmTrunk.y * 0.012 * palmFar;
  vec2 palmDH = vec2(dFdx(palmH), dFdy(palmH));
  vec3 palmSX = dFdx(-vViewPosition);
  vec3 palmSY = dFdy(-vViewPosition);
  vec3 palmR1 = cross(palmSY, normal);
  vec3 palmR2 = cross(normal, palmSX);
  float palmDet = dot(palmSX, palmR1) * faceDirection;
  vec3 palmGrad = sign(palmDet) * (palmDH.x * palmR1 + palmDH.y * palmR2);
  vec3 palmN = normalize(abs(palmDet) * normal - palmGrad);
  normal = palmBark > 0.5 ? palmN : nonPerturbedNormal;
}
`

const TRUNK_AO = /* glsl */ `
{
  float palmAo = vColor.a * mix(1.0, texture2D(roughnessMap, vRoughnessMapUv).r, palmBark);
  reflectedLight.indirectDiffuse *= palmAo;
  reflectedLight.indirectSpecular *= palmAo;
}
`

function inj(stage: 'vertex' | 'fragment', anchor: string, where: Injection['where'], code: string, label: string): Injection {
  return { stage, anchor, where, code, label }
}

/** 葉片の模様（64×256、u が幅、v が長さ）。中肋は淡く、平行脈、縁は少し暗く黄色い。sRGB */
function makeLeafletTexture(): DataTexture {
  const W = 64
  const H = 256
  const r = stream(SEED, 'palms/leafTex')
  const col = new Float32Array(W)
  for (let x = 0; x < W; x++) col[x] = (r() - 0.5) * 0.05
  const data = new Uint8Array(W * H * 4)
  for (let y = 0; y < H; y++) {
    const v = y / (H - 1)
    const along = 0.03 * Math.sin(v * 37.0 + r() * 0.3)
    for (let x = 0; x < W; x++) {
      const u = x / (W - 1)
      const d = Math.abs(u - 0.5)
      let L = 0.9
      L += 0.1 * Math.exp(-Math.pow(d / 0.035, 2))
      L -= 0.05 * Math.pow(Math.sin(u * Math.PI * 14), 8)
      L -= 0.1 * Math.pow(d * 2, 4)
      L += (r() - 0.5) * 0.035 + col[x] * 0.6 + along * 0.4
      const yel = 0.1 * Math.pow(d * 2, 6)
      const i = (y * W + x) * 4
      data[i] = Math.min(255, Math.round(255 * L * (1 + yel)))
      data[i + 1] = Math.min(255, Math.round(255 * L * (1 + yel * 0.6)))
      data[i + 2] = Math.min(255, Math.round(255 * L * (1 - yel)))
      data[i + 3] = 255
    }
  }
  const t = new DataTexture(data, W, H, RGBAFormat, UnsignedByteType)
  t.colorSpace = SRGBColorSpace
  t.wrapS = ClampToEdgeWrapping
  t.wrapT = ClampToEdgeWrapping
  t.magFilter = LinearFilter
  t.minFilter = LinearMipmapLinearFilter
  t.generateMipmaps = true
  t.name = 'palmLeaflet'
  t.needsUpdate = true
  return t
}

export interface PalmMaterials {
  trunk: MeshStandardMaterial
  leaves: MeshPhysicalMaterial
  fallen: MeshPhysicalMaterial
  trunkDepth: MeshDepthMaterial
  leafDepth: MeshDepthMaterial
  /** low ティアの影だけのメッシュの本描画（頂点で画面の外へ出す） */
  proxy: MeshBasicMaterial
  /** 遠くの影の代理（レイヤー 20。Lighting が白い材質で上書きして描く） */
  far: MeshBasicMaterial
  uniforms: { uPalmPix: IUniform<number>; uTransColor: IUniform<Color>; uTransStrength: IUniform<number> }
  dispose(): void
}

export function makePalmMaterials(tier: QualityTier, bark: { color: Texture; normal: Texture; arm: Texture }, gl: WebGLRenderer): PalmMaterials {
  const leafTex = makeLeafletTexture()
  leafTex.anisotropy = Math.min(tier === 'high' ? 8 : 4, gl.capabilities.getMaxAnisotropy())
  const uniforms = {
    uPalmPix: { value: 0.001 },
    uTransColor: { value: new Color(0.9, 1.0, 0.42) },
    uTransStrength: { value: 0.55 },
  }

  const trunk = patchMaterial(
    new MeshStandardMaterial({
      color: '#ffffff',
      map: bark.color,
      normalMap: bark.normal,
      normalScale: new Vector2(1.2, 1.2),
      roughnessMap: bark.arm,
      roughness: 1,
      metalness: 0,
      vertexColors: true,
    }),
    {
      key: 'palms/trunk',
      tier,
      features: ['wind', 'lightHook', 'srgbVertexColor'],
      defines: WIND_DEFINES,
      inject: [
        inj('vertex', '#include <common>', 'after', `${WIND_PARS}\nattribute vec3 aTrunk;\nvarying vec3 vPalmTrunk;`, 'palm-pars'),
        inj('vertex', '#include <begin_vertex>', 'after', `${WIND_VERTEX}\nvPalmTrunk = aTrunk;`, 'palm-wind'),
        inj('fragment', '#include <common>', 'after', TRUNK_PARS_FRAG, 'palm-trunk-pars'),
        inj('fragment', '#include <color_fragment>', 'after', TRUNK_COLOR, 'palm-trunk-color'),
        inj('fragment', '#include <roughnessmap_fragment>', 'after', TRUNK_ROUGH, 'palm-trunk-rough'),
        inj('fragment', '#include <normal_fragment_maps>', 'after', TRUNK_NORMAL, 'palm-trunk-normal'),
        inj('fragment', '#include <aomap_fragment>', 'after', TRUNK_AO, 'palm-trunk-ao'),
      ],
    },
  )
  trunk.name = 'palmTrunk'

  const leafInject: Injection[] = [
    inj('vertex', '#include <common>', 'after', `${WIND_PARS}\nattribute vec4 aLat;\nvarying float vPalmAlpha;`, 'palm-pars'),
    inj('vertex', '#include <begin_vertex>', 'after', `${WIND_VERTEX}\n${WIDEN_VERTEX}`, 'palm-wind'),
    inj('fragment', '#include <common>', 'after', 'varying float vPalmAlpha;', 'palm-leaf-pars'),
    inj(
      'fragment',
      '#include <color_fragment>',
      'after',
      // 樹冠の中の暗さ: AO（頂点色の a）の一部を直接光にも掛ける（影の地図で解けない樹冠の内側の自己遮蔽）
      'diffuseColor.a = vPalmAlpha;\ndiffuseColor.rgb *= mix(1.0, vColor.a, 0.45);\nif (!gl_FrontFacing) diffuseColor.rgb *= vec3(1.08, 1.1, 0.95);',
      'palm-leaf-color',
    ),
    inj('fragment', '#include <aomap_fragment>', 'after', AO_LEAF, 'palm-leaf-ao'),
  ]
  const makeLeaves = () =>
    patchMaterial(
      new MeshPhysicalMaterial({
        color: '#ffffff',
        map: leafTex,
        vertexColors: true,
        roughness: 0.4,
        metalness: 0,
        specularIntensity: 0.5,
        side: DoubleSide,
        alphaToCoverage: true,
      }),
      {
        key: 'palms/leaves',
        tier,
        features: ['wind', 'foliage', 'srgbVertexColor'],
        defines: WIND_DEFINES,
        uniforms,
        inject: leafInject,
      },
    )
  const leaves = makeLeaves()
  leaves.name = 'palmLeaves'
  const fallen = makeLeaves()
  fallen.name = 'palmFallen'
  fallen.polygonOffset = true
  fallen.polygonOffsetFactor = -1
  fallen.polygonOffsetUnits = -4

  const depthInject: Injection[] = [
    inj('vertex', '#include <common>', 'after', WIND_PARS, 'palm-pars'),
    inj('vertex', '#include <begin_vertex>', 'after', WIND_VERTEX, 'palm-wind'),
  ]
  const leafDepth = makeDepthMaterial('palms/frond', { features: ['wind'], inject: depthInject, defines: WIND_DEFINES })
  const trunkDepth = makeDepthMaterial('palms/frond-trunk', { features: ['wind'], inject: depthInject, defines: WIND_DEFINES })

  const proxy = patchMaterial(new MeshBasicMaterial({ color: '#000000', side: DoubleSide }), {
    key: 'palms/proxy',
    tier,
    features: [],
    inject: [inj('vertex', '#include <project_vertex>', 'after', 'gl_Position = vec4(2.0, 2.0, 2.0, 1.0);', 'palm-proxy-clip')],
  })
  proxy.name = 'palmShadowProxy'
  const far = new MeshBasicMaterial({ color: '#ffffff' })
  far.name = 'palmFarShadow'

  return {
    trunk,
    leaves,
    fallen,
    trunkDepth,
    leafDepth,
    proxy,
    far,
    uniforms,
    dispose() {
      for (const m of [trunk, leaves, fallen, trunkDepth, leafDepth, proxy, far]) m.dispose()
      leafTex.dispose()
    },
  }
}
