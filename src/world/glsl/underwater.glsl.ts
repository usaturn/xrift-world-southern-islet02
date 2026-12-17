/**
 * 水中の吸収・散乱・コースティクス（Spec §5.C）。C が書く。D（水中の砂）と G（水に浸かる岩）が使う。
 *
 * float islWaterLevel(float R, float sdf);
 *   水面の高さ = mix(0, R, smoothstep(−3, −0.8, sdf))。R は swRunup の遡上の水位、sdf は coastA.g（汀線までの符号付き距離）。
 *   coastA は頂点でしか読めないので、呼び出し側が頂点で求めて varying で渡す。zW = level − y。
 * vec2 islWaterSlope(vec2 xz);
 *   水面の細かい傾き（短い波 3 本の解析式。参照なし）。屈折の揺らぎに使う。
 * vec2 islRefractXZ(vec2 xz, float zW, vec2 waterSlope);
 *   海底側の参照（模様・砂紋・コースティクス）をずらした座標 xz − zW·0.25·waterSlope。
 * float islCaustics(vec3 wpos, float zW, vec2 waterSlope);
 *   太陽の直接光に掛ける倍率（コースティクス）。1 = 変えない。屈折した太陽の向きに 2 回引いて min（low・VR は 1 回）。
 * vec3 islUnderwater(vec3 col, vec3 wpos, vec3 nW, float zW, vec2 waterSlope);
 *   col: 水が無いときの海底の色（直接光と環境光を含む）、zW: 水深（level − y）、waterSlope: 水面の傾き。
 *   コースティクスを col の太陽の分（約 8 割）に掛け、下り exp(−σ_t·zW/μ_sun)・上り exp(−σ_t·zW/|cos θ_refr|) を掛け、
 *   内側の散乱 uInscatter·(1 − 上り) を足す。直接光にだけコースティクスを掛けたい呼び出し側は、col に掛けずに
 *   islCaustics を直接光へ掛け、islUnderwaterNoCaustics を使う。
 *
 * 値の目安（砂の albedo に対する倍率）: 水深 1 m ≈ (0.41, 0.88, 0.95)（淡いシアン）、3 m ≈ (0.07, 0.68, 0.86)（ターコイズ）。
 * ティア: SW_LOOKBACK > 4 が high（コースティクス 2 回）。uDetail = 0（VR 中）は 1 回。
 * uCaustOfs・uWobble は Ocean が毎フレーム書く（UNDERWATER_BIND）。
 */
import { Vector4, type IUniform } from 'three'
import type { GlslChunk } from './globals.glsl'

/** Ocean が毎フレーム書く（コースティクスの移動量と、屈折の揺らぎの短い波の位相） */
export const UNDERWATER_BIND: { uCaustOfs: IUniform<Vector4>; uWobble: IUniform<Vector4> } = {
  /** (1 枚目の xy, 2 枚目の xy)。コースティクスの繰り返し単位 */
  uCaustOfs: { value: new Vector4(0, 0, 0, 0) },
  /** (位相 1, 位相 2, 位相 3, 振幅の倍率) */
  uWobble: { value: new Vector4(0, 0, 0, 1) },
}

/** 屈折の揺らぎの短い波: [λ (m), 風の向きからのずれ（度）, 傾きの振幅 k·A] */
export const WOBBLE_WAVES: ReadonlyArray<readonly [number, number, number]> = [
  [1.9, 18, 0.07],
  [1.25, -27, 0.06],
  [0.8, 41, 0.05],
]

const COMMON = /* glsl */ `
uniform vec4 uCaustOfs;
uniform vec4 uWobble;
#define ISL_CAUSTIC_TILE 1.6
float islWaterLevel(float R, float sdf){ return mix(0.0, R, smoothstep(-3.0, -0.8, sdf)); }
`

function wobbleGlsl(): string {
  const lines = WOBBLE_WAVES.map(([lambda, deg, ka], i) => {
    const k = (2 * Math.PI) / lambda
    const a = (deg * Math.PI) / 180
    return `  { vec2 d = vec2(c0 * ${Math.cos(a).toFixed(6)} - s0 * ${Math.sin(a).toFixed(6)}, c0 * ${Math.sin(a).toFixed(6)} + s0 * ${Math.cos(a).toFixed(6)});
    s += d * (${ka.toFixed(4)} * cos(${k.toFixed(6)} * dot(d, xz) - uWobble[${i}])); }`
  })
  return /* glsl */ `
vec2 islWaterSlope(vec2 xz){
  float c0 = WIND_DIR.x, s0 = WIND_DIR.y;
  vec2 s = vec2(0.0);
${lines.join('\n')}
  return s * uWobble.w;
}
`
}

const FRAGMENT = /* glsl */ `
vec2 islRefractXZ(vec2 xz, float zW, vec2 waterSlope){ return xz - max(zW, 0.0) * 0.25 * waterSlope; }
// 屈折した太陽の向き（上向き、水の屈折率 1.333）
vec3 islSunRefr(){
  vec3 L = normalize(uSunDir);
  float sinT = sqrt(max(0.0, 1.0 - L.y * L.y)) / 1.333;
  float muT = sqrt(max(0.0025, 1.0 - sinT * sinT));
  vec2 h = length(L.xz) > 1e-5 ? normalize(L.xz) * sinT : vec2(0.0);
  return vec3(h.x, muT, h.y);
}
// 参照は分岐の外で行う（暗黙の微分を使うので、画素ごとに変わる条件の早い return の後で引かない）
float islCaustics(vec3 wpos, float zW, vec2 waterSlope){
  float z = max(zW, 0.0);
  vec3 Lr = islSunRefr();
  // この点を照らす水面の点 = 屈折した太陽の向きへ zW だけ上った所
  vec2 p = islRefractXZ(wpos.xz, z, waterSlope) + Lr.xz / Lr.y * z;
  vec2 uv = p * (1.0 / ISL_CAUSTIC_TILE);
  float c = texture(uWaterDetail, uv + uCaustOfs.xy).b;
  float cz;
#if SW_LOOKBACK > 4
  if (uDetail > 0.5) {
    float c2 = texture(uWaterDetail, mat2(0.8090, 0.5878, -0.5878, 0.8090) * uv * 1.13 + uCaustOfs.zw).b;
    cz = 0.45 + 2.2 * min(c, c2);
  } else {
    cz = 0.45 + 1.6 * c;
  }
#else
  cz = 0.45 + 1.6 * c;
#endif
  // 浅すぎる所は焦点が合わず、深い所は散って弱まる（zW ≤ 0 は 1）
  return mix(1.0, cz, smoothstep(0.02, 0.35, z) * exp(-z / 9.0));
}
vec3 islUnderwaterNoCaustics(vec3 col, vec3 wpos, float zW){
  if (zW <= 0.0) return col;
  vec3 sigT = uSigmaA + uSigmaS;
  float muSun = islSunRefr().y;
  vec3 v = normalize(cameraPosition - wpos);
  float sinView = sqrt(max(0.0, 1.0 - v.y * v.y)) / 1.333;
  float muView = sqrt(max(0.05, 1.0 - sinView * sinView));
  vec3 down = exp(-sigT * zW / muSun);
  vec3 up = exp(-sigT * zW / muView);
  return col * down * up + uInscatter * (1.0 - up);
}
vec3 islUnderwater(vec3 col, vec3 wpos, vec3 nW, float zW, vec2 waterSlope){
  float cz = islCaustics(wpos, zW, waterSlope);
  if (zW <= 0.0) return col;
  // 太陽の直接光の分（およそ 8 割、上を向いた面ほど多い）にだけ掛ける
  float sunPart = 0.8 * clamp(nW.y, 0.0, 1.0);
  return islUnderwaterNoCaustics(col * mix(1.0, cz, sunPart), wpos, zW);
}
`

export const UNDERWATER_CHUNK: GlslChunk = {
  uniforms: ['uSigmaA', 'uSigmaS', 'uInscatter', 'uSunDir', 'uWaterDetail'],
  bind: UNDERWATER_BIND as unknown as Record<string, IUniform>,
  vertex: COMMON + wobbleGlsl(),
  fragment: COMMON + wobbleGlsl() + FRAGMENT,
}
