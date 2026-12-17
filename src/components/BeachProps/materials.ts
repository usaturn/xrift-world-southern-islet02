/**
 * 浜の小物の材質（Spec §5.G）。どれも patchMaterial で、雲の影（cloudShadow）と直接光の差し替え（lightHook）を持つ。
 *
 * 共通の頂点の属性（part.ts の Merger が作る）:
 * - aPat: 模様の座標、aItem: 材質ごとの物の値、aGround: (地面の高さ, Tas, E, 砂の高さ)
 * 遡上帯の物は D と同じ swDry で濡れる（albedo ×0.75、粗さ 0.15）。濡れは頂点で求める（小さな物なので十分）。
 */
import {
  Color,
  DataTexture,
  DoubleSide,
  FrontSide,
  LinearFilter,
  LinearMipmapLinearFilter,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  RedFormat,
  RepeatWrapping,
  UnsignedByteType,
} from 'three'
import type { QualityTier } from '../../world/quality'
import { mulberry32 } from '../../world/rng'
import { patchMaterial, type Injection } from '../../world/shaderPatch'

// ---------------------------------------------------------------- 共通の GLSL

const V_COMMON = /* glsl */ `
attribute vec4 aGround;
attribute vec4 aItem;
attribute vec2 aPat;
varying vec4 vItem;
varying vec2 vPat;
varying float vIslWet;
varying float vSandY;
varying float vGroundH;
`

const F_COMMON = /* glsl */ `
varying vec4 vItem;
varying vec2 vPat;
varying float vIslWet;
varying float vSandY;
varying float vGroundH;
float islLuma(vec3 c){ return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
float islH1(vec2 p){ return float(islHash2(ivec2(floor(p)))) / 4294967295.0; }
// 高さ h（m）の凹凸で view 空間の法線 n を曲げる（p は view 空間の位置）
vec3 islBumpNormal(vec3 n, vec3 p, float h){
  vec3 dpdx = dFdx(p), dpdy = dFdy(p);
  float dhdx = dFdx(h), dhdy = dFdy(h);
  vec3 r1 = cross(dpdy, n), r2 = cross(n, dpdx);
  float det = dot(dpdx, r1);
  vec3 g = sign(det) * (dhdx * r1 + dhdy * r2);
  return normalize(abs(det) * n - g);
}
// 小さな凹凸を画素より細かいときに消す（模様の座標の 1 画素あたりの変化 w）
float islFadeFine(float w){ return 1.0 - smoothstep(0.35, 0.9, w); }
`

const V_PASS = /* glsl */ `
vItem = aItem;
vPat = aPat;
vSandY = aGround.w;
vGroundH = aGround.x;
`

/** 遡上の濡れ（頂点）。地面からの高さの 1.5 倍の高さの点として swDry を引く */
const V_WET = /* glsl */ `
{
  float islE = aGround.z;
  float islW = 0.0;
  if (islE > 0.02) {
    float lift = max(0.0, vIslWorldPos.y - aGround.x);
    float H = aGround.x + lift * 1.5;
    float dry = swDry(aGround.y, islE, vIslWorldPos.xz, H);
    float hN = (H - SW_RMIN * islE) / ((SW_RMAX - SW_RMIN) * islE);
    islW = max(1.0 - smoothstep(3.0, 45.0, dry), 0.55 * swBaseline(hN));
  }
  vIslWet = islW;
}
`

const F_WET = /* glsl */ `
diffuseColor.rgb *= mix(1.0, 0.75, vIslWet);
roughnessFactor = mix(roughnessFactor, 0.15, vIslWet);
`

function commonInject(key: string): Injection[] {
  return [
    { stage: 'vertex', anchor: '#include <common>', where: 'after', code: V_COMMON, label: `${key}/vcommon` },
    { stage: 'fragment', anchor: '#include <common>', where: 'after', code: F_COMMON, label: `${key}/fcommon` },
    { stage: 'vertex', anchor: '#include <begin_vertex>', where: 'after', code: V_PASS, label: `${key}/pass` },
    { stage: 'vertex', anchor: '#include <project_vertex>', where: 'after', code: V_WET, label: `${key}/wet` },
  ]
}

const BUMP_APPLY = /* glsl */ `
normal = islBumpNormal(normal, -vViewPosition, islBumpH);
`

// ---------------------------------------------------------------- 貝

const SHELL_F_EXTRA = /* glsl */ `
varying vec2 vEdge;
varying vec4 vHole;
uniform sampler2D uRule30;
vec3 islSrgb(vec3 c){ return pow(c, vec3(2.2)); }
// 外側の色。base に模様の無い平均の色、rough・clear・bump を書く
vec3 islShellOuter(int k, float sd, vec2 uv, float tag, out vec3 base, out float rough, out float clear, out float bump){
  float u = uv.x, t = uv.y;
  float nA = islVnoise(vec2(u * 7.0, t * 2.3) + sd * 61.0);
  float nB = islVnoise(vec2(u * 23.0, t * 9.0) + sd * 17.0);
  float growth = 0.5 + 0.5 * sin(t * 6.2832 * 55.0 + nA * 5.0);
  vec3 c;
  rough = 0.45; clear = 0.0; bump = 0.0;
  if (k == 0) {            // サザエ: 緑がかった褐色、螺肋の間が暗い、白い斑
    base = islSrgb(vec3(0.42, 0.37, 0.27));
    float cord = 0.5 + 0.5 * cos(u * 6.2832 * 9.0);
    c = base * mix(0.55, 1.15, cord) * (0.85 + 0.3 * nB);
    c = mix(c, islSrgb(vec3(0.74, 0.70, 0.62)), smoothstep(0.62, 0.75, nA) * 0.7);
    bump = growth * 0.00012 + cord * 0.0002;
    rough = 0.6;
  } else if (k == 1) {     // タケノコガイ: クリームに褐色の斑の帯
    base = islSrgb(vec3(0.86, 0.77, 0.6));
    float band = smoothstep(0.26, 0.3, u) * (1.0 - smoothstep(0.44, 0.48, u));
    float dash = step(0.45, fract(t * 13.0 + nA * 0.4));
    float band2 = smoothstep(0.62, 0.65, u) * (1.0 - smoothstep(0.7, 0.73, u));
    vec3 brown = islSrgb(vec3(0.5, 0.29, 0.14));
    c = mix(base, brown, max(band * dash, band2 * 0.6));
    c *= 0.9 + 0.2 * nB;
    bump = growth * 0.0001;
    rough = 0.35;
  } else if (k == 2) {     // アマオブネ: 黒に白いジグザグ
    base = islSrgb(vec3(0.2, 0.2, 0.19));
    float zig = abs(fract(u * 5.0) - 0.5) * 0.35;
    float s = smoothstep(0.62, 0.7, fract(t * 15.0 + zig + nA * 0.15));
    c = mix(islSrgb(vec3(0.1, 0.1, 0.095)), islSrgb(vec3(0.82, 0.8, 0.72)), s);
    bump = growth * 0.00008;
    rough = 0.4;
  } else if (k == 3) {     // バイ: 白地に褐色の大きな斑が 2〜3 列
    base = islSrgb(vec3(0.85, 0.8, 0.7));
    float rows = smoothstep(0.2, 0.3, abs(fract(u * 2.5) - 0.5) * 2.0);
    float bl = smoothstep(0.5, 0.6, islVnoise(vec2(t * 10.0, u * 9.0) + sd * 30.0)) * (1.0 - rows * 0.7);
    c = mix(base, islSrgb(vec3(0.42, 0.22, 0.1)), bl);
    bump = growth * 0.0001;
    rough = 0.4;
  } else if (k == 4) {     // イモガイ: rule 30 の三角の網目と 2 本の帯
    base = islSrgb(vec3(0.84, 0.78, 0.66));
    float ca = texture(uRule30, vec2(u * 1.0 + sd, t * 0.7)).r;
    float bands = max(smoothstep(0.08, 0.0, abs(u - 0.38)), smoothstep(0.07, 0.0, abs(u - 0.72)));
    vec3 dark = islSrgb(vec3(0.38, 0.2, 0.08));
    c = mix(base, dark, clamp(ca * 0.85 + bands * 0.6, 0.0, 1.0));
    bump = growth * 0.00006;
    rough = 0.3;
  } else if (k == 5) {     // タマガイ: 滑らかな淡い褐色、縫合の下が明るい
    base = islSrgb(vec3(0.78, 0.65, 0.5));
    c = base * (0.9 + 0.15 * nA);
    c = mix(c, islSrgb(vec3(0.9, 0.86, 0.78)), smoothstep(0.75, 0.9, u) * 0.6);
    bump = growth * 0.00005;
    rough = 0.28;
  } else if (k == 6) {     // ホタテ: 赤・橙・桃・紫の同心の帯
    float hue = fract(sd * 7.13);
    base = hue < 0.3 ? islSrgb(vec3(0.72, 0.36, 0.24)) : hue < 0.55 ? islSrgb(vec3(0.78, 0.55, 0.5)) : hue < 0.8 ? islSrgb(vec3(0.5, 0.32, 0.42)) : islSrgb(vec3(0.82, 0.66, 0.35));
    float conc = 0.5 + 0.5 * sin(t * 38.0 + nA * 4.0);
    c = base * mix(0.7, 1.12, conc) * (0.9 + 0.2 * nB);
    c = mix(c, islSrgb(vec3(0.9, 0.86, 0.8)), smoothstep(0.6, 0.8, islVnoise(vec2(u * 30.0, t * 12.0) + sd)) * 0.5);
    bump = 0.00008 * sin(t * 160.0);
    rough = 0.5;
  } else if (k == 7) {     // ザルガイ: 白に近いクリーム、縁に褐色の同心の帯
    base = islSrgb(vec3(0.86, 0.8, 0.68));
    float conc = smoothstep(0.6, 1.0, t) * (0.5 + 0.5 * sin(t * 50.0 + nA * 3.0));
    c = mix(base, islSrgb(vec3(0.62, 0.45, 0.3)), conc * 0.6) * (0.92 + 0.16 * nB);
    bump = 0.0001 * sin(t * 140.0);
    rough = 0.55;
  } else if (k == 8) {     // ハマグリ: 灰褐色に山形の線と放射の帯
    base = islSrgb(vec3(0.62, 0.55, 0.46));
    float tent = abs(fract(u * 9.0 + abs(fract(t * 6.0) - 0.5)) - 0.5);
    float rays = smoothstep(0.42, 0.5, abs(fract(u * 2.0 + sd) - 0.5));
    c = mix(base, islSrgb(vec3(0.3, 0.22, 0.17)), smoothstep(0.08, 0.02, tent) * 0.7 + rays * 0.35);
    c *= 0.92 + 0.12 * sin(t * 45.0 + nA * 2.0);
    bump = 0.00006 * sin(t * 180.0 + nA * 3.0);
    rough = 0.3;
    clear = 0.25;
  } else if (k == 9) {     // タカラガイ: 黄色いキイロダカラか、斑のあるハナビラダカラ
    bool spotted = fract(sd * 3.7) > 0.55;
    base = spotted ? islSrgb(vec3(0.82, 0.76, 0.66)) : islSrgb(vec3(0.86, 0.74, 0.42));
    c = base;
    if (spotted) {
      float sp = smoothstep(0.62, 0.68, islVnoise(vec2(u * 34.0, t * 22.0) + sd * 9.0));
      c = mix(c, islSrgb(vec3(0.32, 0.2, 0.12)), sp);
    } else {
      float ring = smoothstep(0.05, 0.0, abs(length(vec2(cos(u * 6.2832) * 0.7, t * 2.0 - 1.0)) - 0.62));
      c = mix(c, islSrgb(vec3(0.85, 0.6, 0.3)), ring * 0.7);
    }
    // 腹と殻口の歯は白
    c = mix(c, islSrgb(vec3(0.94, 0.92, 0.86)) * (0.8 + 0.2 * step(0.5, fract(t * 26.0))), tag);
    rough = 0.12;
    clear = 0.6;
  } else {                 // タコノマクラ: 白っぽい灰に 5 弁の花紋と小孔
    base = vec3(0.66, 0.64, 0.58);
    float a = u * 6.2832;
    float petalA = abs(cos(2.5 * a));
    float petal = smoothstep(0.06, 0.0, abs(t - 0.38 - 0.18 * (1.0 - petalA))) * smoothstep(0.45, 0.9, petalA) * step(t, 0.62);
    float pores = smoothstep(0.55, 0.7, islVnoise(vec2(u * 140.0, t * 60.0)));
    c = base * (1.0 - 0.22 * petal) * (1.0 - 0.12 * pores * (1.0 - tag));
    if (tag > 0.5) {  // 裏: 放射の溝
      c *= 1.0 - 0.25 * smoothstep(0.03, 0.0, abs(fract(u * 5.0) - 0.5) * t);
    }
    bump = -0.00012 * petal - 0.00006 * pores;
    rough = 0.9;
  }
  return c;
}
`

const SHELL_V_EXTRA = /* glsl */ `
attribute vec2 aEdge;
attribute vec4 aHole;
varying vec2 vEdge;
varying vec4 vHole;
`

const SHELL_V_PASS = /* glsl */ `
vEdge = aEdge;
vHole = aHole;
`

const SHELL_FRAGMENT = /* glsl */ `
float islClear = 0.0;
float islClearR = 0.25;
float islBumpH = 0.0;
{
  if (vHole.w > 0.0 && distance(vIslWorldPos, vHole.xyz) < vHole.w) discard;
  int k = int(vItem.x + 0.5);
  float sd = vItem.y;
  float cond = vItem.z;     // 0 破片、1 摩耗、2 新しい
  float bleach = vItem.w;
  bool isBack = !gl_FrontFacing;
  vec3 base; float rough; float clear; float bump;
  vec3 col = islShellOuter(k, sd, vPat, vEdge.x, base, rough, clear, bump);
  float fine = islFadeFine(fwidth(vPat.y) * 40.0);
  if (cond < 1.5) {
    // 摩耗: 模様のコントラスト ×0.35（破片は ×0.5）、灰色に寄せ、凸の所を白く削る
    float keep = cond < 0.5 ? 0.5 : 0.35;
    col = mix(base, col, keep);
    col = mix(col, vec3(islLuma(col)), 0.35);
    float convex = smoothstep(0.0, 0.45, vEdge.y);
    col = mix(col, vec3(0.6, 0.58, 0.53), convex * 0.75);
    rough = mix(0.6, 0.75, fract(sd * 13.1));
    clear = 0.0;
    bump *= 0.5;
  } else {
    rough = min(rough, 0.35);
    clear = max(clear, 0.2);
  }
  if (isBack && k != 10) {
    // 内側: 白い磁器色（AO 0.7）。サザエは真珠層の干渉色
    vec3 inner = vec3(0.7, 0.68, 0.63) * 0.82;
    if (k == 8) inner = mix(inner, vec3(0.35, 0.2, 0.3), smoothstep(0.75, 0.95, vPat.y) * 0.6);
    if (k == 0 && cond > 0.5) {
      float ndv = abs(dot(normalize(vNormal), normalize(vViewPosition)));
      vec3 film = 0.5 + 0.5 * cos(6.2832 * (ndv * 1.6 + vec3(0.0, 0.33, 0.67)) + vPat.y * 3.0);
      inner = mix(vec3(0.6, 0.6, 0.58), film * 0.75, 0.45);
      rough = 0.2;
    } else {
      rough = 0.35;
    }
    col = mix(inner, col * 0.8, 0.12);
    bump = 0.0;
    // 殻の中の砂
    if (vIslWorldPos.y < vSandY) {
      float g = islVnoise(vIslWorldPos.xz * 900.0);
      col = vec3(0.4, 0.35, 0.27) * (0.85 + 0.3 * g);
      rough = 0.9;
    }
  }
  // 割れた縁・殻口の唇は白い石灰の層
  if (vEdge.x > 0.5 && k != 9 && k != 10) {
    col = vec3(0.64, 0.62, 0.57) * (0.9 + 0.2 * islVnoise(vPat * 300.0));
    rough = 0.85;
    clear = 0.0;
  }
  col *= bleach;
  diffuseColor.rgb = col;
  roughnessFactor = rough;
  islClear = clear;
  islClearR = k == 9 ? 0.12 : 0.3;
  islBumpH = bump * fine;
}
`

const SHELL_CLEAR = /* glsl */ `
#ifdef USE_CLEARCOAT
material.clearcoat = clamp(max(islClear, 0.55 * vIslWet), 0.0, 1.0);
material.clearcoatRoughness = clamp(islClearR + geometryRoughness, 0.0525, 1.0);
#endif
`

/** rule 30（イモガイの模様）。192×512 の R8、LINEAR（Spec §5.G） */
export function makeRule30Texture(): DataTexture {
  const W = 192
  const H = 512
  const data = new Uint8Array(W * H)
  const r = mulberry32(30303)
  let row = new Uint8Array(W)
  for (let i = 0; i < W; i++) row[i] = r() < 0.5 ? 1 : 0
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) data[y * W + x] = row[x] ? 255 : 0
    const next = new Uint8Array(W)
    for (let x = 0; x < W; x++) {
      const a = row[(x + W - 1) % W]
      const b = row[x]
      const c = row[(x + 1) % W]
      next[x] = a ^ (b | c)
    }
    row = next
  }
  const t = new DataTexture(data, W, H, RedFormat, UnsignedByteType)
  t.wrapS = RepeatWrapping
  t.wrapT = RepeatWrapping
  t.magFilter = LinearFilter
  t.minFilter = LinearMipmapLinearFilter
  t.generateMipmaps = true
  t.name = 'rule30'
  t.needsUpdate = true
  return t
}

export function makeShellMaterial(tier: QualityTier, rule30: DataTexture): MeshPhysicalMaterial {
  const m = new MeshPhysicalMaterial({ color: 0xffffff, roughness: 0.5, metalness: 0, side: DoubleSide, clearcoat: tier === 'high' ? 1 : 0 })
  m.name = 'props/shell'
  return patchMaterial(m, {
    key: 'props/shell',
    tier,
    features: ['noise', 'swash', 'worldPos', 'cloudShadow', 'lightHook'],
    uniforms: { uRule30: { value: rule30 } },
    inject: [
      ...commonInject('props/shell'),
      { stage: 'vertex', anchor: '#include <common>', where: 'after', code: SHELL_V_EXTRA, label: 'props/shell/vextra' },
      { stage: 'fragment', anchor: '#include <common>', where: 'after', code: SHELL_F_EXTRA, label: 'props/shell/fextra' },
      { stage: 'vertex', anchor: '#include <begin_vertex>', where: 'after', code: SHELL_V_PASS, label: 'props/shell/vpass' },
      { stage: 'fragment', anchor: '#include <roughnessmap_fragment>', where: 'after', code: SHELL_FRAGMENT + F_WET, label: 'props/shell/color' },
      { stage: 'fragment', anchor: '#include <normal_fragment_maps>', where: 'after', code: BUMP_APPLY, label: 'props/shell/bump' },
      { stage: 'fragment', anchor: '#include <lights_physical_fragment>', where: 'after', code: SHELL_CLEAR, label: 'props/shell/clear' },
    ],
  })
}

// ---------------------------------------------------------------- サンゴ片・漂着物・ヤシの実（1 つの材質、aSub で分ける）

const DEBRIS_V_EXTRA = /* glsl */ `
attribute float aSub;
attribute vec2 aEdge;
varying float vSub;
varying vec2 vEdge;
`
const DEBRIS_V_PASS = /* glsl */ `
vSub = aSub;
vEdge = aEdge;
`
const DEBRIS_F_EXTRA = /* glsl */ `
varying float vSub;
varying vec2 vEdge;
`

/**
 * aSub: 0 サンゴ片、1 ヤシの殻の外、2 殻の内（繊維）、3 軽石、4 モモタマナ、5 ゴバンノアシ、6 仏炎苞、7 ロープ、
 * 8 ヤシの実、9 実の内、10 海藻の帯、11 気胞、12 ガンガゼの殻、13 棘
 * aItem: (種 0..1, 白化, 新しさ（1 = 新しい）, 0)
 */
const DEBRIS_FRAGMENT = /* glsl */ `
float islBumpH = 0.0;
{
  int s = int(vSub + 0.5);
  float sd = vItem.x;
  float bleach = vItem.y;
  vec3 col = diffuseColor.rgb;
  float rough = 0.85;
  if (s == 0) {
    // サンゴ片: 白化した #e8e2d0、2.2 mm の孔（個虫の穴）
    vec2 q = vPat / 0.0022;
    vec2 cell = floor(q);
    float h = float(islHash2(ivec2(cell) + ivec2(int(sd * 97.0), 3))) / 4294967295.0;
    vec2 c = vec2(fract(h * 13.7), fract(h * 71.3)) * 0.5 + 0.25;
    float d = length(fract(q) - c);
    float fade = islFadeFine(fwidth(q.x) + fwidth(q.y));
    float pit = (1.0 - smoothstep(0.16, 0.3, d)) * fade;
    col = vec3(0.807, 0.761, 0.631) * (0.92 + 0.12 * islVnoise(vPat * 80.0));
    col *= mix(1.0, 0.5, pit);
    // 下側に薄い藻の染み
    col = mix(col, vec3(0.5, 0.52, 0.38), smoothstep(0.03, 0.0, vIslWorldPos.y - vGroundH) * 0.35 * fract(sd * 5.3));
    if (vEdge.x > 0.5) col *= 0.88;
    islBumpH = -pit * 0.0005;
    rough = 0.88;
  } else if (s == 1 || s == 8) {
    // ヤシの殻の外・ヤシの実: 縦の繊維の筋
    float f = islVnoise(vec2(vPat.x * 220.0, vPat.y * 9.0) + sd * 40.0);
    float f2 = islVnoise(vec2(vPat.x * 900.0, vPat.y * 30.0));
    vec3 fib = col * (0.86 + 0.2 * f + 0.1 * f2);
    // 外皮が残った所（滑らかで灰色がかる）と、剥げて繊維が出た所のまだら
    float skin = smoothstep(0.42, 0.62, islVnoise(vPat * vec2(16.0, 12.0) + sd * 7.0)) * (s == 8 ? 1.0 : 0.85);
    vec3 skn = col * vec3(0.8, 0.76, 0.72) * (0.82 + 0.25 * islVnoise(vPat * vec2(50.0, 35.0)));
    col = mix(fib, skn, skin);
    col *= 0.85 + 0.3 * islVnoise(vPat * vec2(5.0, 4.0) + sd * 3.0);
    islBumpH = (f * 0.0004 + f2 * 0.00015) * (1.0 - 0.7 * skin) * islFadeFine(fwidth(vPat.x) * 220.0);
    rough = s == 8 ? mix(0.75, 0.5, skin) : mix(0.85, 0.65, skin);
  } else if (s == 2 || s == 9) {
    // 殻の内: 粗い繊維
    float f = islVnoise(vec2(vPat.x * 700.0, vPat.y * 40.0) + sd * 20.0);
    float g = islVnoise(vec2(vPat.x * 2200.0, vPat.y * 120.0));
    col *= 0.6 + 0.55 * f + 0.25 * g;
    islBumpH = (f * 0.0012 + g * 0.0004) * islFadeFine(fwidth(vPat.x) * 700.0);
    rough = 0.95;
  } else if (s == 3) {
    // 軽石: 灰色に小さな穴
    vec3 p = vIslWorldPos * 380.0;
    float a = islVnoise(p.xz + p.y * 1.7);
    float pit = smoothstep(0.62, 0.75, a);
    col *= (0.9 + 0.2 * islVnoise(p.zx * 0.2)) * mix(1.0, 0.55, pit);
    islBumpH = -pit * 0.0007 * islFadeFine(fwidth(p.x));
    rough = 0.95;
  } else if (s == 4 || s == 5) {
    float f = islVnoise(vec2(vPat.x * 60.0, vPat.y * 260.0) + sd * 13.0);
    col *= 0.8 + 0.35 * f;
    islBumpH = f * 0.0003;
    rough = 0.82;
  } else if (s == 6) {
    // 仏炎苞: 縦の細い筋
    float f = 0.5 + 0.5 * sin(vPat.x * 1300.0 + islVnoise(vPat * vec2(40.0, 6.0)) * 6.0);
    col *= 0.82 + 0.25 * f;
    islBumpH = f * 0.00025 * islFadeFine(fwidth(vPat.x) * 200.0);
    rough = 0.72;
  } else if (s == 7) {
    // ロープ: よりの筋
    float f = 0.5 + 0.5 * sin(vPat.x * 1.5 + vPat.y * 900.0);
    col *= 0.75 + 0.35 * f;
    islBumpH = f * 0.0006;
    rough = 0.7;
  } else if (s == 10) {
    rough = 0.55;
  } else if (s == 11) {
    rough = 0.32;
  } else if (s == 12) {
    rough = 0.5;
  } else if (s == 13) {
    rough = 0.28;
  } else if (s == 15) {
    // 瓶の中の砂
    float g = islVnoise(vIslWorldPos.xz * 1100.0 + vIslWorldPos.y * 700.0);
    col *= 0.82 + 0.36 * g;
    rough = 0.95;
  } else if (s == 16) {
    // コルク: 細かい孔
    float g = islVnoise(vPat * vec2(2600.0, 900.0));
    col *= mix(1.0, 0.55, smoothstep(0.62, 0.72, g)) * (0.9 + 0.2 * islVnoise(vPat * 300.0));
    islBumpH = -smoothstep(0.62, 0.72, g) * 0.0002;
    rough = 0.9;
  } else if (s == 17) {
    // 巻いた紙: 繊維と黄ばみ
    float g = islVnoise(vPat * vec2(800.0, 3000.0));
    col *= 0.93 + 0.1 * g;
    col = mix(col, col * vec3(0.92, 0.82, 0.62), smoothstep(0.4, 0.9, islVnoise(vPat * 60.0)) * 0.5);
    rough = 0.85;
  } else if (s == 18 || s == 19) {
    // 麻ひも・網: よりの筋
    float f = 0.5 + 0.5 * sin(vPat.x * 3.0 + vPat.y * 2400.0);
    col *= 0.75 + 0.35 * f;
    rough = 0.9;
  } else if (s == 20) {
    // エボシガイの柄: 濡れた暗い紫褐色
    col *= 0.85 + 0.3 * islVnoise(vPat * vec2(40.0, 900.0));
    rough = 0.3;
  } else {
    // エボシガイの殻板: 白い板と橙の縁
    rough = 0.4;
  }
  col *= bleach;
  diffuseColor.rgb = col;
  roughnessFactor = rough;
}
`

export function makeDebrisMaterial(tier: QualityTier, key = 'props/debris'): MeshStandardMaterial {
  const m = new MeshStandardMaterial({ color: 0xffffff, roughness: 0.85, metalness: 0, side: DoubleSide, vertexColors: true })
  m.name = key
  return patchMaterial(m, {
    key,
    tier,
    features: ['noise', 'swash', 'worldPos', 'cloudShadow', 'lightHook', 'skyVis'],
    inject: [
      ...commonInject(key),
      { stage: 'vertex', anchor: '#include <common>', where: 'after', code: DEBRIS_V_EXTRA, label: `${key}/vextra` },
      { stage: 'fragment', anchor: '#include <common>', where: 'after', code: DEBRIS_F_EXTRA, label: `${key}/fextra` },
      { stage: 'vertex', anchor: '#include <begin_vertex>', where: 'after', code: DEBRIS_V_PASS, label: `${key}/vpass` },
      { stage: 'fragment', anchor: '#include <roughnessmap_fragment>', where: 'after', code: DEBRIS_FRAGMENT + F_WET, label: `${key}/color` },
      { stage: 'fragment', anchor: '#include <normal_fragment_maps>', where: 'after', code: BUMP_APPLY, label: `${key}/bump` },
    ],
  })
}

/** 海藻（帯の透光を足す。葉の透光の色と強さは lightHook の uTransColor・uTransStrength） */
export function makeSeaweedMaterial(tier: QualityTier): MeshStandardMaterial {
  const key = 'props/seaweed'
  const m = new MeshStandardMaterial({ color: 0xffffff, roughness: 0.55, metalness: 0, side: DoubleSide, vertexColors: true })
  m.name = key
  return patchMaterial(m, {
    key,
    tier,
    features: ['noise', 'swash', 'worldPos', 'cloudShadow', 'lightHook', 'foliage'],
    uniforms: { uTransColor: { value: new Color(0.55, 0.36, 0.1) }, uTransStrength: { value: 0.45 } },
    inject: [
      ...commonInject(key),
      { stage: 'vertex', anchor: '#include <common>', where: 'after', code: DEBRIS_V_EXTRA, label: `${key}/vextra` },
      { stage: 'fragment', anchor: '#include <common>', where: 'after', code: DEBRIS_F_EXTRA, label: `${key}/fextra` },
      { stage: 'vertex', anchor: '#include <begin_vertex>', where: 'after', code: DEBRIS_V_PASS, label: `${key}/vpass` },
      { stage: 'fragment', anchor: '#include <roughnessmap_fragment>', where: 'after', code: DEBRIS_FRAGMENT + F_WET, label: `${key}/color` },
      { stage: 'fragment', anchor: '#include <normal_fragment_maps>', where: 'after', code: BUMP_APPLY, label: `${key}/bump` },
    ],
  })
}

// ---------------------------------------------------------------- シーグラス

const SEAGLASS_GLOW = /* glsl */ `
reflectedLight.directDiffuse += diffuseColor.rgb * uSunColor * uSunIntensity * 0.15 * vIslSunCloud;
`

export function makeSeaGlassMaterial(tier: QualityTier): MeshStandardMaterial {
  const key = 'props/seaglass'
  const m = new MeshStandardMaterial({ color: 0xffffff, roughness: 0.65, metalness: 0, vertexColors: true, transparent: false, opacity: 0.9, alphaToCoverage: true, side: FrontSide })
  m.name = key
  return patchMaterial(m, {
    key,
    tier,
    features: ['noise', 'swash', 'worldPos', 'cloudShadow', 'lightHook'],
    inject: [
      ...commonInject(key),
      { stage: 'fragment', anchor: '#include <roughnessmap_fragment>', where: 'after', code: 'roughnessFactor = 0.65;\n' + F_WET, label: `${key}/color` },
      { stage: 'fragment', anchor: '#include <lights_fragment_maps>', where: 'after', code: SEAGLASS_GLOW, label: `${key}/glow` },
    ],
  })
}

// ---------------------------------------------------------------- 砂のスカート

const SKIRT_V = /* glsl */ `
attribute vec4 aGround;
attribute float aAlpha;
varying vec4 vSkGround;
varying float vSkAlpha;
`
const SKIRT_V_PASS = /* glsl */ `
vSkGround = aGround;
vSkAlpha = aAlpha;
`
const SKIRT_F = /* glsl */ `
varying vec4 vSkGround;
varying float vSkAlpha;
`
const SKIRT_COLOR = /* glsl */ `
{
  float islR; float islFilm;
  vec3 c = islSandAlbedo(vIslWorldPos.xz, vSkGround.x, vSkGround.yzw, islR, islFilm);
  diffuseColor.rgb = c;
  diffuseColor.a = vSkAlpha;
  roughnessFactor = islR;
}
`

/**
 * 砂のスカートの材質。色と濡れは D の islSandAlbedo（地形と同じ式）。MSAA があれば alphaToCoverage、
 * 無ければアルファの合成（renderOrder −3 は呼び出し側）。どちらも depthWrite false。
 */
export function makeSkirtMaterial(tier: QualityTier, msaa: boolean): MeshStandardMaterial {
  const key = msaa ? 'props/skirt/a2c' : 'props/skirt/blend'
  const m = new MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.9,
    metalness: 0,
    transparent: !msaa,
    // MSAA のときも深度を書かない（書くと、後から描く接触の影がスカートの盛り上がりの下に隠れ、物の周りが明るい輪になる）。
    // 物の埋まった部分を覆うため、スカートは物の後に描く（renderOrder 1、呼び出し側）
    depthWrite: false,
    alphaToCoverage: msaa,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  })
  m.name = key
  return patchMaterial(m, {
    key,
    tier,
    features: ['noise', 'swash', 'coast', 'sand', 'worldPos', 'cloudShadow', 'lightHook'],
    inject: [
      { stage: 'vertex', anchor: '#include <common>', where: 'after', code: SKIRT_V, label: `${key}/v` },
      { stage: 'fragment', anchor: '#include <common>', where: 'after', code: SKIRT_F, label: `${key}/f` },
      { stage: 'vertex', anchor: '#include <begin_vertex>', where: 'after', code: SKIRT_V_PASS, label: `${key}/pass` },
      { stage: 'fragment', anchor: '#include <roughnessmap_fragment>', where: 'after', code: SKIRT_COLOR, label: `${key}/color` },
    ],
  })
}
