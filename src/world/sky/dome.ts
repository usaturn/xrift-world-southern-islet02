/**
 * 空のドーム（Spec §5.B の 2・3・8）。B が持つ。
 *
 * - BoxGeometry の裏面を、カメラを中心に（頂点で mat3(viewMatrix) だけを掛けて）遠い面のすぐ手前に描く。
 *   透明物の列（renderOrder −0.5）に入れ、不透明物と海が深度を書いた後に、見えている画素だけで計算する。
 * - 地平線より上: 空の LUT + 雲のキューブ（事前乗算）+ 解析の太陽円盤（周辺減光付き）+ 雲の縁のゆらぎ。
 * - 地平線より下: islFarSea（遠くの海）と、遠くの島影（環礁の別のモツ。地球の丸みで根元が隠れる）。
 * - 環境用（PMREM の撮影）は太陽円盤・ゆらぎ・島を除き、下半球を一定の色（砂の照り返し、または深い海）にする。
 * - 半精度の描画先が無い端末（ISL_SKY_FALLBACK）は、キューブの代わりに 2.5D の雲の層を描く。
 * - sampler: 通常 2（LUT・キューブ）、代替 2（LUT・天気）。
 */
import { BackSide, BoxGeometry, Mesh, NoBlending, ShaderMaterial, type IUniform, type Texture, type Vector4 } from 'three'
import { AERIAL_CHUNK } from '../glsl/aerial.glsl'
import { glslDefines } from '../glsl/globals.glsl'
import { NOISE } from '../glsl/noise.glsl'
import type { QualityTier } from '../quality'
import { ATMOSPHERE_GLSL } from './atmosphere'
import { SKY_SHADER_DECLS, sharedSkyUniforms } from './cloudCube'
import { WEATHER_GLSL } from './weather'

/** 太陽の角半径（rad）と立体角（sr） */
export const SUN_ANG_R = (0.2665 * Math.PI) / 180
export const SUN_SOLID_ANGLE = 6.8e-5
/** 環境用の下半球の放射輝度（陸 = 砂の照り返し、海 = 深い海の色） */
export const ENV_LOWER_LAND: readonly [number, number, number] = [0.31, 0.27, 0.21]
export const ENV_LOWER_OCEAN: readonly [number, number, number] = [0.02, 0.07, 0.11]

/**
 * 遠くの島（環礁の別のモツ）。方位（度、北 +Z から東 +X へ）、距離（m）、長さ（m）、木の高さ（m）、種。
 * V09（方位 −10〜80°）の格子の端の帯（N2）にかからない方位に置く。V01（方位 120〜200°）からは 145° の島が見える。
 */
export const FAR_ISLANDS: ReadonlyArray<{ az: number; dist: number; len: number; h: number; seed: number }> = [
  { az: 145, dist: 8500, len: 1500, h: 17, seed: 1 },
  { az: 222, dist: 10000, len: 2400, h: 19, seed: 2 },
  { az: 281, dist: 7000, len: 900, h: 15, seed: 3 },
]

export type DomeMode = 'view' | 'envLand' | 'envOcean'

function islandsGlsl(): string {
  const lines = FAR_ISLANDS.map((s) => {
    const az = (s.az * Math.PI) / 180
    const halfW = s.len / 2 / s.dist
    return `  islFarIsland(V, camH, tanEl, dTanEl, col, ${az.toFixed(6)}, ${s.dist.toFixed(1)}, ${halfW.toFixed(6)}, ${s.h.toFixed(1)}, ${s.seed.toFixed(1)});`
  })
  return lines.join('\n')
}

const VERT = /* glsl */ `
varying vec3 vIslDir;
void main(){
  vIslDir = mat3(modelMatrix) * position;
  vec4 p = projectionMatrix * vec4(mat3(viewMatrix) * vIslDir, 1.0);
  gl_Position = p;
  gl_Position.z = p.w * 0.999999;
}
`

function fragment(mode: DomeMode, fallback: boolean): string {
  const view = mode === 'view'
  const lower = mode === 'envLand' ? ENV_LOWER_LAND : ENV_LOWER_OCEAN
  return /* glsl */ `
${SKY_SHADER_DECLS}
uniform samplerCube uClouds;
uniform float uCloudsOn;
uniform vec4 uRuffleOff;
varying vec3 vIslDir;
${ATMOSPHERE_GLSL}
${AERIAL_CHUNK.fragment}
${NOISE.fragment}
${fallback ? WEATHER_GLSL : ''}

// 周期 256 で繋がる fBm（オクターブを正確に 2 倍ずつにする。islFbm の 2.03 倍は移流の折り返しで継ぎ目が出る）
float islPerFbm(vec2 p, int oct){
  float s = 0.0, a = 0.5, n = 0.0;
  for (int i = 0; i < 4; i++){
    if (i >= oct) break;
    s += a * (islVnoise(p + vec2(float(i) * 37.0, float(i) * 91.0)) * 2.0 - 1.0);
    n += a; p *= 2.0; a *= 0.5;
  }
  return s / n;
}

uint islDitherHash(uvec2 p){
  uint h = p.x * 0x8da6b343u ^ p.y * 0xd8163841u;
  h ^= h >> 15; h *= 0x2c1b3c6du; h ^= h >> 12; h *= 0x297a2d39u; h ^= h >> 15;
  return h;
}

// 遠くの島。s = 島の中心からの方位の差 / 半幅（−1..1）で、木の高さの輪郭を作る
float islIslandTop(float s, float hTree, float seed){
  float a = abs(s);
  if (a >= 1.0) return -1.0;
  float body = smoothstep(1.0, 0.55, a);
  float h = mix(2.5, hTree, body);
  h += (islVnoise(vec2(s * 46.0 + seed * 37.0, seed * 11.0)) - 0.5) * 5.0 * body;
  h += (islVnoise(vec2(s * 13.0 + seed * 5.0, seed * 3.0 + 7.0)) - 0.5) * 4.0 * body;
  return h;
}
// tanEl・dTanEl は main の一様な流れで求めた仰角の正接とその画素の幅（分岐の中で fwidth を使わない）
void islFarIsland(vec3 V, float camH, float tanEl, float dTanEl, inout vec3 col, float azc, float D, float halfW, float hTree, float seed){
  float az = atan(V.x, V.z);
  float daz = mod(az - azc + 3.14159265, 6.2831853) - 3.14159265;
  float s = daz / halfW;
  if (abs(s) >= 1.0) return;
  float dip = sqrt(2.0 * camH / EARTH_R);
  // 海が手前で視線を止める（水平線より下で、海までの距離が島より近い）
  if (tanEl < -dip){
    float disc = tanEl * tanEl - 2.0 * camH / EARTH_R;
    float dSea = EARTH_R * (-tanEl - sqrt(max(disc, 0.0)));
    if (dSea < D) return;
  }
  float h = camH + D * tanEl + D * D / (2.0 * EARTH_R);
  float top = islIslandTop(s, hTree, seed);
  float dh = max(D * dTanEl, 1e-3);
  float cov = clamp((top - h) / dh + 0.5, 0.0, 1.0) * clamp(h / dh + 0.5, 0.0, 1.0);
  if (cov <= 0.0) return;
  // 樹冠: 見る人の側へ傾いた粗い面。日の当たる側・陰の側と、樹冠の凹凸の明暗
  vec3 Vh = normalize(vec3(V.x, 0.0, V.z));
  vec3 n = normalize(-Vh * 0.55 + vec3(0.0, 0.85, 0.0));
  float ndl = max(dot(n, uSunDir), 0.0);
  float rel = clamp(h / max(top, 0.5), 0.0, 1.0);
  float leaf = 0.75 + 0.5 * islVnoise(vec2(s * 120.0 + seed * 13.0, h * 0.35));
  vec3 alb = vec3(0.040, 0.066, 0.030) * leaf * mix(0.55, 1.0, rel);
  vec3 skyIrr = 3.14159265 * islSkyLut(vec3(0.0, 1.0, 0.0)) * 0.55;
  vec3 L = alb / 3.14159265 * (uSunColor * uSunIntensity * ndl * 0.7 + skyIrr);
  float T = exp(-HAZE_BETA * D);
  vec3 c = L * T + islAirlight(V) * (1.0 - T);
  col = mix(col, c, cov);
}

#ifdef ISL_SKY_FALLBACK
// 2.5D の雲の層（半精度の描画先が無い端末）。高さ 1300 m の面で被覆を引き、値ノイズで形を付ける
vec4 islLayerClouds(vec3 V, vec3 sky){
  if (V.y <= 0.0) return vec4(0.0);
  float y = max(V.y, 0.02);
  vec2 p = V.xz * (CLOUD_REPROJ_H / y);
  float cov = islCoverageAt(p);
  if (cov <= 0.0) return vec4(0.0);
  vec2 q = p / 280.0 + uRuffleOff.zw;
  float n = islPerFbm(q, 4) * 0.5 + 0.5;
  float d = smoothstep(0.35, 0.75, cov * 0.9 + n * 0.55);
  float a = d * smoothstep(0.0, 0.12, V.y);
  float shade = mix(0.62, 1.0, smoothstep(0.3, 0.9, n));
  vec3 lit = uSunColor * uSunIntensity * 0.32 * shade + islSkyLut(vec3(0.0, 1.0, 0.0)) * 2.0;
  float dist = CLOUD_REPROJ_H / y;
  float T = exp(-HAZE_BETA * 0.25 * dist);
  vec3 c = lit * T + sky * (1.0 - T);
  return vec4(c * a, a);
}
#endif

void main(){
  vec3 V = normalize(vIslDir);
  vec3 col;
${
  view
    ? /* glsl */ `
  float camH = max(cameraPosition.y, 0.05);
  // 画素の幅（derivative）は分岐の前の一様な流れで求める
  float tanEl = V.y / max(length(V.xz), 1e-4);
  float dTanEl = fwidth(tanEl);
  vec2 rp = V.xz * (CLOUD_REPROJ_H / max(V.y, 0.03)) / 70.0 + uRuffleOff.xy;
  float rfw = length(fwidth(rp));
  vec3 S = normalize(uSunDir);
  float rS = length(cross(V, S)) / ${Math.sin(SUN_ANG_R).toFixed(8)};
  float rAA = max(fwidth(rS), 1e-3);
  if (V.y < 0.0){
    col = islFarSea(V, camH);
${islandsGlsl()}
  } else {
    vec3 sky = islSkyLut(V);
    vec4 cl = vec4(0.0);
#ifdef ISL_SKY_FALLBACK
    cl = islLayerClouds(V, sky);
#else
    if (uCloudsOn > 0.5) cl = textureLod(uClouds, V, 0.0);
    // 雲の縁のゆらぎ: キューブの解像度より細かい縁を、雲の層の面に貼った値ノイズで足す（風で流す）
    if (cl.a > 0.002 && cl.a < 0.998){
      float k = smoothstep(0.03, 0.2, V.y) * (1.0 - smoothstep(0.35, 0.9, rfw));
      if (k > 0.0){
        float nz = islPerFbm(rp, 3);
        float edge = 4.0 * cl.a * (1.0 - cl.a);
        float a2 = clamp(cl.a + nz * 0.55 * edge * k, 0.0, 1.0);
        cl.rgb *= a2 / cl.a;
        cl.a = a2;
      }
    }
#endif
    col = sky * (1.0 - cl.a) + cl.rgb;
${islandsGlsl()}
    // 太陽円盤（周辺減光 u = 0.6。平均が E/Ω になるように 1 − u/3 で割る）
    if (dot(V, S) > 0.0 && rS < 1.6){
      float r = rS;
      float disk = 1.0 - smoothstep(1.0 - rAA, 1.0 + rAA, r);
      float mu = sqrt(max(0.0, 1.0 - min(r, 1.0) * min(r, 1.0)));
      float ld = (1.0 - 0.6 * (1.0 - mu)) / 0.8;
      vec3 Ls = min(uSunColor * uSunIntensity * (ld / ${SUN_SOLID_ANGLE.toExponential(3)}), vec3(30000.0));
      col += Ls * disk * (1.0 - cl.a);
    }
  }
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  float dz = float(islDitherHash(uvec2(gl_FragCoord.xy)) & 1023u) / 1023.0 - 0.5;
  gl_FragColor.rgb += dz / 255.0;
`
    : /* glsl */ `
  if (V.y < 0.0){
    col = vec3(${lower.map((v) => v.toFixed(3)).join(', ')});
  } else {
    vec3 sky = islSkyLut(V);
    vec4 cl = vec4(0.0);
#ifdef ISL_SKY_FALLBACK
    cl = islLayerClouds(V, sky);
#else
    if (uCloudsOn > 0.5) cl = textureLod(uClouds, V, 0.0);
#endif
    col = sky * (1.0 - cl.a) + cl.rgb;
  }
  gl_FragColor = vec4(col, 1.0);
`
}
}
`
}

export interface DomeOptions {
  mode: DomeMode
  tier: QualityTier
  fallback: boolean
  clouds: IUniform<Texture | null>
  cloudsOn: IUniform<number>
  /** 雲の縁のゆらぎの移流（xy = 70 m の目、zw = 280 m の目。どちらも 256 で折り返す） */
  ruffle: IUniform<Vector4>
}

export function createDomeMaterial(o: DomeOptions): ShaderMaterial {
  const view = o.mode === 'view'
  const m = new ShaderMaterial({
    name: `isl.skyDome.${o.mode}`,
    vertexShader: VERT,
    fragmentShader: glslDefines(o.tier) + '\n' + fragment(o.mode, o.fallback),
    uniforms: {
      ...sharedSkyUniforms(),
      uClouds: o.clouds,
      uCloudsOn: o.cloudsOn,
      uRuffleOff: o.ruffle,
    },
    defines: o.fallback ? { ISL_SKY_FALLBACK: '' } : {},
    side: BackSide,
    transparent: view,
    blending: NoBlending,
    depthTest: view,
    depthWrite: false,
    toneMapped: view,
  })
  return m
}

/** ドームのメッシュ（カメラを中心に描くので、箱の大きさは near より大きければよい） */
export function createDome(material: ShaderMaterial, renderOrder: number): Mesh {
  const mesh = new Mesh(new BoxGeometry(10, 10, 10), material)
  mesh.frustumCulled = false
  mesh.renderOrder = renderOrder
  mesh.name = 'isl.skyDome'
  return mesh
}
