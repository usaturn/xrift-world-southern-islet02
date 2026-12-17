/**
 * 砂の色と濡れ（Spec §5.D）。D が書く。G の砂のスカートも使う。
 *
 * vec3 islSandAlbedo(vec2 xz, float H, vec3 coast, out float rough, out float film);
 *   coast = (Tas, E, sdf)。乾湿を含む地面の線形の albedo を返す（地形と同じ式なので、スカートの色が地形と一致する）。
 *   rough は粗さ、film は表面の水膜（0..1）。dFdx を使うので、一様な制御の流れの中で呼ぶ。
 *   水中の吸収（islUnderwater）は含まない。光を当てた後に呼び出し側が掛ける（水深は islGround の zW）。
 *   配列テクスチャは bindSandArrays で入れる（G はスカートの材質を作るときに useMaterialArrays の値を渡す）。
 *
 * IslGround islGround(vec3 P, vec3 coast);
 *   地形の材質（Terrain/material.ts）が使う本体。islSandAlbedo はこれを包む。ISL_GROUND_NORMAL を定義した材質では
 *   砂の細部の法線（接線空間、ISL_RIP_T・ISL_RIP_B・+Y の基底）と、水中の砂紋・風下の盛り上がりの傾き（世界の xz の
 *   高さの勾配）も返す。ISL_SAND_FX を定義した材質（wind・foam の feature を持つ地形）だけ、突風で流れる砂と
 *   遡上の上端に残る泡を足す。
 *
 * 帯（Spec §5.D の表）:
 * - 乾いた砂: sand_dry（風紋）と sand_wet（締まった平らな砂）の色を ASSET_STATS の平均で割り、目標の反射率
 *   線形 (0.56, 0.52, 0.46) に正規化する。風紋は d 5.5〜16 の斑の部分だけ（rip）。それ以外は sand_wet の細部。
 *   20〜40 m の低周波で albedo ±8 %、粗さ ±0.05。
 * - 風紋の向き: 風（WIND_DIR）に直交。配列テクスチャは行を下から詰める（v = 0 が画像の下）ので、ASSET_STATS の
 *   rippleAngle（画像の下へ測った角度）の符号を反転して UV を回す。揺らぎは回転ではなく v の 0.68 m の歪み（25 m の
 *   ノイズ。±10° に当たる）で付ける（場所ごとに回転させると、原点から離れた所で UV が伸びる）。
 * - 濡れと乾き: swDry と同じ式で、最後に水から出てからの秒数 dt から水膜（3.5 s）・湿り（60 s）・長い記憶を作る。
 *   少しの水で大きく暗くなる（sqrt(wet)）。Lekner–Dorf（a = 0.6）にさらに ×0.7（Spec は ×0.8。N5 の比に合わせた）、彩度 +10 %。
 * - 漂着物の帯: islWrackH・islWrackH2 の ±0.06 m に shells の質感と有機物のしみ。露出度 E ≥ 0.6 の浜だけ
 *   （G の wrackPoints と同じ条件）。古い帯は白っぽく乾いた色で 0.5 倍の濃さ。最大遡上の跡の細い茶色の線。
 * - 腐植: groundMask.r（樹冠・低木。d ≥ 11 の所だけ）と、植生の線の内側（d 15.5〜19 を 9 m のノイズで揺らす）。
 * - 水中: 水深 0〜0.3 m で mix(wetAlb, dryAlb, 0.35) へ寄せる。海草（coastB.g）とサンゴ片（coastB.b、coral の輝度を
 *   50 % の強さで掛け、繰り返しを 10 m のノイズで揺らす）。
 * - 近くの砂粒（ISL_GRAINS、uDetail > 0.5）: 1.2 mm と 3 mm のセルで輝度 ±12 %、3 % 有孔虫のピンク、2 % 暗い粒、
 *   5 % 白い貝片（粗さ 0.3）。画素の幅がセルの 0.5〜1.25 倍で消す。
 * - 繰り返しを消す（ISL_STOCH、uDetail > 0.5）: Quilez の方法 3 で 2 回引き、Heitz–Neyret のヒストグラムを保つ混ぜ方。
 *   offset の切り替えで mip が跳ばないよう、勾配は textureGrad で渡す。
 *
 * 共有の配列テクスチャ（uSandColor・uSandNormal・uSandArm）は SAND_UNIFORMS に置き、bindSandArrays で入れる
 * （同じ参照を全材質で共有する）。uSandDrift（突風で流れる砂の移動量）は時計の abs から CPU で求める getter。
 */
import type { DataArrayTexture, IUniform } from 'three'
import { Vector2 } from 'three'
import { ASSET_STATS } from '../assetStats'
import { scrollOf, worldTime } from '../clock'
import { WIND_DIR } from '../constants'
import { ARRAY_LAYERS } from '../textureArrays'
import type { GlslChunk } from './globals.glsl'

/** 乾いた砂の目標の反射率（線形。環礁の炭酸塩の砂） */
export const SAND_DRY_TARGET: readonly [number, number, number] = [0.56, 0.52, 0.46]

/** 突風で流れる砂の筋の速さ（m/s）と、風に沿った向きの筋の長さ（m。ノイズの 1 単位） */
const DRIFT_SPEED = 3.5
const DRIFT_ALONG = 1.5

function f(v: number): string {
  const s = String(v)
  return /[.e]/.test(s) ? s : `${s}.0`
}
function v3(a: readonly number[]): string {
  return `vec3(${f(a[0])}, ${f(a[1])}, ${f(a[2])})`
}

/** 風紋の UV の基底（世界の xz）。u 軸 = T（山の線の向き）、v 軸 = B（T × B = +Y の右手系） */
function rippleBasis(): { T: [number, number]; B: [number, number] } {
  const l = Math.hypot(WIND_DIR[0], WIND_DIR[1])
  const w = [WIND_DIR[0] / l, WIND_DIR[1] / l]
  // 風に直交する向き（山の線の向き）
  const gamma = Math.atan2(-w[0], w[1])
  // テクスチャの中の山の線の角度（UV の +u から +v へ。v は画像の上向き）
  const alpha = -ASSET_STATS.sand_dry.rippleAngle
  const phi = gamma + alpha
  return { T: [Math.cos(phi), Math.sin(phi)], B: [Math.sin(phi), -Math.cos(phi)] }
}

const RB = rippleBasis()
const LAYER = (name: (typeof ARRAY_LAYERS)[number]) => f(ARRAY_LAYERS.indexOf(name))
const lum = (c: readonly number[]) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]

const FRAGMENT = /* glsl */ `
uniform sampler2DArray uSandColor;
uniform sampler2DArray uSandNormal;
uniform sampler2DArray uSandArm;
uniform vec2 uSandDrift;

#define ISL_LD ${LAYER('sand_dry')}
#define ISL_LW ${LAYER('sand_wet')}
#define ISL_LS ${LAYER('shells')}
#define ISL_LC ${LAYER('coral')}
#define ISL_LR ${LAYER('rock')}
const vec3 ISL_MU_DRY = ${v3(ASSET_STATS.sand_dry.meanLinear)};
const vec3 ISL_MU_WET = ${v3(ASSET_STATS.sand_wet.meanLinear)};
const vec3 ISL_MU_SHELLS = ${v3(ASSET_STATS.shells.meanLinear)};
const float ISL_LUM_CORAL = ${f(lum(ASSET_STATS.coral.meanLinear))};
const float ISL_LUM_ROCK = ${f(lum(ASSET_STATS.rock.meanLinear))};
const vec3 ISL_DRY = ${v3(SAND_DRY_TARGET)};
const vec3 ISL_HUMUS = vec3(0.24, 0.21, 0.16);
const vec3 ISL_SEAGRASS = vec3(0.05, 0.075, 0.035);
const vec2 ISL_RIP_T = vec2(${f(RB.T[0])}, ${f(RB.T[1])});
const vec2 ISL_RIP_B = vec2(${f(RB.B[0])}, ${f(RB.B[1])});

float islLum(vec3 c){ return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

// ---- 確率的なタイリング（Quilez の方法 3。2 つの offset と混ぜる重み）
struct IslTile { vec2 oa; vec2 ob; float t; };
IslTile islTile(vec2 uv, float salt){
  IslTile r; r.oa = vec2(0.0); r.ob = vec2(0.0); r.t = 0.0;
#ifdef ISL_STOCH
  if (uDetail > 0.5) {
    float l = islVnoise(uv * 0.37 + vec2(salt, 1.7 * salt)) * 8.0;
    float ia = floor(l);
    r.t = smoothstep(0.2, 0.8, l - ia);
    r.oa = fract(ia * vec2(0.7548776662, 0.5698402910) + 0.137 * salt);
    r.ob = fract((ia + 1.0) * vec2(0.7548776662, 0.5698402910) + 0.137 * salt);
  }
#endif
  return r;
}
// 2 回引いて Heitz–Neyret の混ぜ方（(a·w1 + b·w2 − μ)/√(w1² + w2²) + μ）で合わせる
vec4 islArr(sampler2DArray s, float layer, vec2 uv, IslTile tl, vec2 gx, vec2 gy, vec4 mu){
  vec4 a = textureGrad(s, vec3(uv + tl.oa, layer), gx, gy);
  if (tl.t <= 0.001) return a;
  vec4 b = textureGrad(s, vec3(uv + tl.ob, layer), gx, gy);
  if (tl.t >= 0.999) return b;
  float w1 = 1.0 - tl.t, w2 = tl.t;
  return (a * w1 + b * w2 - mu) * inversesqrt(w1 * w1 + w2 * w2) + mu;
}
// nor_gl（0..1）を接線空間の法線に。k で傾きを弱める
vec3 islDecN(vec4 t, float k){
  vec2 xy = (t.xy * 2.0 - 1.0) * k;
  return vec3(xy, sqrt(max(1.0 - dot(xy, xy), 0.0)));
}

// ---- 近くの砂粒（Spec §5.D。参照なし）
uint islGrainHash(ivec2 c){
  uint h = uint(c.x) * 0x8da6b343u ^ uint(c.y) * 0xd8163841u;
  h ^= h >> 16; h *= 0x7feb352du; h ^= h >> 15; h *= 0x846ca68bu; h ^= h >> 16;
  return h;
}
// 一辺 s のセルの砂粒。alb・rough を書き換える。fade は画素の幅で消す重み
void islGrainLayer(vec2 xz, float s, float fade, float specialRate, inout vec3 alb, inout float rough){
  vec2 q = xz / s;
  ivec2 c = ivec2(floor(q));
  vec2 fr = q - floor(q);
  uint h = islGrainHash(c);
  float r0 = float(h & 0xffffu) / 65535.0, r1 = float(h >> 16) / 65535.0;
  uint h2 = h * 0x9e3779b9u + 0x7f4a7c15u; h2 ^= h2 >> 15; h2 *= 0x2c1b3c6du;
  float r2 = float(h2 & 0xffffu) / 65535.0, r3 = float(h2 >> 16) / 65535.0;
  // セル全体の輝度 ±12 %
  alb *= 1.0 + fade * 0.24 * (r0 - 0.5);
  // 特別な粒（セルの中の丸い粒）
  float sel = r1 / specialRate;
  if (sel < 1.0) {
    vec2 ctr = 0.3 + 0.4 * vec2(r2, r3);
    float rad = 0.26 + 0.16 * fract(r0 * 7.13);
    float inside = (1.0 - smoothstep(rad - 0.07, rad + 0.07, length(fr - ctr))) * fade;
    vec3 col; float rg = rough;
    if (sel < 0.3) col = vec3(0.62, 0.38, 0.33) * (0.85 + 0.3 * r2);        // 有孔虫のピンク（3 %）
    else if (sel < 0.5) col = vec3(0.15, 0.14, 0.13) * (0.8 + 0.4 * r3);    // 暗い粒（2 %）
    else { col = vec3(0.85, 0.84, 0.80) * (0.92 + 0.08 * r2); rg = 0.3; }   // 白い貝片（5 %）
    alb = mix(alb, col, inside);
    rough = mix(rough, rg, inside);
  }
}

// ---- 濡れと乾き（swDry と同じ式。加えて、最後に覆った波の s = sqrt(1 − q) を返す。s が小さい = 遡上の上端）
float islSwDryEdge(float Tas, float E, vec2 xz, float H, out float sLast){
  float c = mod(uSwTime - Tas, SW_CYCLE), rmin = SW_RMIN * E;
  sLast = 1.0;
  if (H <= rmin) return 0.0;
  int k = swFind(c); float lastOut = -1e9;
  for (int j = 0; j < SW_LOOKBACK; j++){
    vec4 b = swBore(k - j); float q = (H - rmin) / swA(b, E, xz);
    if (q >= 1.0) continue;
    float s = sqrt(1.0 - q);
    float tIn = b.x + b.y * SW_PU * (1.0 - s), tOut = b.x + b.y * (SW_PU + (1.0 - SW_PU) * s);
    if (c >= tIn && c <= tOut) { sLast = s; return 0.0; }
    if (tOut < c && tOut > lastOut) { lastOut = tOut; sLast = s; }
  }
  return lastOut > -1e8 ? c - lastOut : 1e4;
}

struct IslGround {
  vec3 alb;       // 線形の albedo
  float rough;
  float film;     // 表面の水膜（0..1）
  float wet;      // 濡れ（0..1）
  float zW;       // 水深（m。0 は水の上）
  float humus;
  float rip;
  vec3 tn;        // 砂の細部の法線（接線空間。ISL_RIP_T・ISL_RIP_B・+Y の基底。ISL_GROUND_NORMAL のときだけ）
  vec2 grad;      // 高さの勾配の足し分（世界の xz。水中の砂紋・風下の盛り上がり）
};

IslGround islGround(vec3 P, vec3 coast){
  IslGround g;
  vec2 xz = P.xz; float H = P.y;
  float Tas = coast.x, E = max(coast.y, 0.0), d = coast.z;
  g.tn = vec3(0.0, 0.0, 1.0); g.grad = vec2(0.0);
  g.film = 0.0; g.wet = 0.0; g.zW = 0.0;

  // 画素の幅（m）。砂粒・砂紋・流れる砂を消すのに使う
  vec2 dxz = dFdx(xz), dyz = dFdy(xz);
  float fw = max(length(dxz), length(dyz));

  // ---- 地面のマスク（R 樹冠・低木の腐植、G 風下の尾、B 空の見え方）
  vec4 gm = texture(uGroundMask, (xz - uHiXf.xy) * uHiXf.z);
  float lee = gm.g * smoothstep(3.0, 6.0, d);   // 風下の尾は乾いた砂だけ（遡上が消す）
  float inland = smoothstep(15.5, 19.0, d + 2.0 * (2.0 * islVnoise(xz / 9.0 + 3.3) - 1.0));
  float humus = max(gm.r * smoothstep(11.0, 15.0, d), inland);
  g.humus = humus;

  // ---- UV（風紋の基底。乾いた砂は 25 m の曲がりと 0.8 m の蛇行を足す）
  vec2 uvW = vec2(dot(xz, ISL_RIP_T), dot(xz, ISL_RIP_B));
  vec2 gxW = vec2(dot(dxz, ISL_RIP_T), dot(dxz, ISL_RIP_B)), gyW = vec2(dot(dyz, ISL_RIP_T), dot(dyz, ISL_RIP_B));
  vec2 uvS = uvW / 1.8, gxS = gxW / 1.8, gyS = gyW / 1.8;
  IslTile tW = islTile(uvW, 3.1);

  // 風紋の強さ（前浜の下部・植生の下・物の風下には無い。斑に出る）
  float rip = smoothstep(5.5, 9.0, d) * (1.0 - smoothstep(13.0, 16.0, d)) * (1.0 - lee) * (1.0 - humus);
  if (rip > 0.0) rip *= smoothstep(0.25, 0.55, islVnoise(xz / 6.0 + 2.1));
  g.rip = rip;

  // ---- 締まった平らな砂（sand_wet の細部を平均で割り、乾いた砂の明るさに揃える）
  vec3 wT = islArr(uSandColor, ISL_LW, uvW, tW, gxW, gyW, vec4(ISL_MU_WET, 1.0)).rgb / ISL_MU_WET;
  wT = max(mix(vec3(islLum(wT)), wT, 0.55), vec3(0.0));
  vec3 alb = ISL_DRY * wT;
#ifdef ISL_GROUND_NORMAL
  g.tn = islDecN(islArr(uSandNormal, ISL_LW, uvW, tW, gxW, gyW, vec4(0.5)), 1.0);
#endif
  // ---- 風紋のある乾いた砂
  if (rip > 0.001) {
    vec2 wp = xz + 0.08 * vec2(2.0 * islVnoise(xz / 0.8) - 1.0, 2.0 * islVnoise(xz / 0.8 + 19.3) - 1.0);
    vec2 uvD = vec2(dot(wp, ISL_RIP_T), dot(wp, ISL_RIP_B) + 0.68 * (2.0 * islVnoise(xz / 25.0 + 7.7) - 1.0)) / 1.3;
    vec2 gxD = gxW / 1.3, gyD = gyW / 1.3;
    IslTile tD = islTile(uvD, 0.0);
    // 遠く（画素の幅が波長 11 cm の 1/8 を超える所）では風紋の濃淡と凹凸を弱める（規則的な縞がモアレになる）
    float far = 1.0 - 0.6 * smoothstep(0.012, 0.04, fw);
    vec3 dT = islArr(uSandColor, ISL_LD, uvD, tD, gxD, gyD, vec4(ISL_MU_DRY, 1.0)).rgb / ISL_MU_DRY;
    dT = mix(vec3(islLum(dT)), dT, 0.8) * far + (1.0 - far);
    // 山は粗い粒で明るく、谷は細かい粒で暗い（ARM の高さ。順光でも縞が見える）
    float hgt = islArr(uSandArm, ISL_LD, uvD, tD, gxD, gyD, vec4(0.5)).b;
    dT *= 1.0 + 0.10 * (hgt - 0.5) * far;
    alb = mix(alb, ISL_DRY * max(dT, vec3(0.0)), rip);
#ifdef ISL_GROUND_NORMAL
    // 風紋の凹凸は写真の法線より深くする（波長 11 cm、高さ 6〜8 mm の風紋の風下の面は 20〜30°）
    vec3 tr = islDecN(islArr(uSandNormal, ISL_LD, uvD, tD, gxD, gyD, vec4(0.5)), 1.5 * far);
    g.tn = normalize(mix(g.tn, tr, rip));
#endif
  }

  // ---- 低周波（20〜40 m）の明るさと粗さの揺らぎ
  float lf = islFbm(xz / 30.0 + 11.0, 2);
  alb *= (1.0 + 0.08 * lf) * (1.0 + 0.035 * islFbm(xz / 1.7 + 3.0, 2));   // と 1〜3 m の砂の淘汰のむら（±3.5 %）
  float rough = 0.9 - 0.05 * lf;
  // 風下の砂の尾: 細かい砂で 4 % 明るく、3〜8 mm 盛り上がる
  alb *= 1.0 + 0.04 * lee * (1.0 - humus);
#ifdef ISL_GROUND_NORMAL
  if (lee > 0.01) {
    float e = 0.25;
    float lx = texture(uGroundMask, (xz + vec2(e, 0.0) - uHiXf.xy) * uHiXf.z).g;
    float lz = texture(uGroundMask, (xz + vec2(0.0, e) - uHiXf.xy) * uHiXf.z).g;
    g.grad += 0.006 * vec2(lx - lee, lz - lee) / e;
  }
#endif

#ifdef ISL_SAND_FX
  // ---- 突風で流れる砂（風下へ 3.5 m/s で動く細い筋。突風の強い所だけ）
  float dr = smoothstep(5.0, 7.0, d) * (1.0 - smoothstep(14.0, 16.0, d)) * (1.0 - humus) * (1.0 - lee)
           * (1.0 - smoothstep(0.02, 0.06, fw));
  if (dr > 0.001) {
    dr *= smoothstep(1.0, 1.3, islGust(xz));
    if (dr > 0.001) {
      vec2 q = vec2(dot(xz, ISL_RIP_T) / 0.15, dot(xz, -ISL_RIP_B) / ${f(DRIFT_ALONG)}) - uSandDrift;
      float st = smoothstep(0.55, 0.85, islVnoise(q) * (0.6 + 0.4 * islVnoise(q * vec2(0.37, 0.21) + 5.0)) / 0.8) * dr;
      alb *= 1.0 + 0.06 * st;
      g.tn = normalize(mix(g.tn, vec3(0.0, 0.0, 1.0), 0.5 * st));
    }
  }
#endif

  // ---- 近くの砂粒
#ifdef ISL_GRAINS
  if (uDetail > 0.5 && fw < 0.0038 && humus < 0.99) {
    float f1 = 1.0 - smoothstep(0.5 * 0.0012, 1.25 * 0.0012, fw);
    float f3 = 1.0 - smoothstep(0.5 * 0.003, 1.25 * 0.003, fw);
    if (f1 > 0.0) islGrainLayer(xz, 0.0012, f1, 0.06, alb, rough);
    islGrainLayer(xz + 0.37, 0.003, f3, 0.10, alb, rough);
  }
#endif

  // ---- 濡れと乾き、水位と水深
  float base = 0.0, level = 0.0, dt = 1e4, sLast = 1.0;
  float hTop = SW_RMIN * E + 1.25 * (SW_RMAX - SW_RMIN) * E + 0.05;
  if (E > 0.01 && d > -3.0 && H < hTop) {
    dt = islSwDryEdge(Tas, E, xz, H, sLast);
    float covered = 1.0 - step(0.001, dt);
    vec3 nz = vec3(islVnoise(xz * 3.1), islFbm(xz * 0.7 + 7.0, 2), islVnoise(xz * 11.0 + 3.0));
    float jit = 1.0 + 0.3 * nz.y;                                // 乾く速さのむら（粒径・高さの違い）
    g.film = (1.0 - covered) * exp(-dt / (3.5 * jit));          // 表面の水膜が染み込む（約 3.5 s）
    float moist = exp(-dt / (60.0 * jit));                       // 砂の中の水が乾く（約 60 s）
    float hN = (H - SW_RMIN * E) / ((SW_RMAX - SW_RMIN) * E);
    base = swBaseline(hN);
    // 長い記憶（最大遡上の少し下まで湿る）。湿った帯の上端は線としてはっきり見えるので、記憶の値を急な段にして斑で崩す
    float baseW = smoothstep(0.10, 0.35, base * (0.75 + 0.5 * nz.x));
    float wet = max(max(moist, baseW), covered);
    wet = clamp(wet + (nz.z - 0.5) * 1.4 * wet * (1.0 - wet), 0.0, 1.0);   // 乾く境目だけを斑にする
    g.wet = wet;
    // 水位（汀線の近くは遡上の水位 R、沖は静水面）
    float u; int k;
    float R = swRunup(Tas, E, xz, u, k);
    level = mix(0.0, R, smoothstep(-3.0, -0.8, d));
  }
  g.zW = max(level - H, 0.0);
  if (g.zW > 0.0) g.wet = 1.0;

  vec3 dryAlb = alb;
  vec3 wetAlb = 0.4 * dryAlb / (1.0 - 0.6 * dryAlb) * 0.70;              // Lekner–Dorf（a = 0.6）にさらに ×0.7（N5）
  wetAlb = max(mix(vec3(islLum(wetAlb)), wetAlb, 1.10), vec3(0.0));      // 彩度 +10 %
  alb = mix(dryAlb, wetAlb, sqrt(g.wet));                                // 少しの水で大きく暗くなる
  rough = mix(rough, 0.55, g.wet);

  // 最大遡上の跡の細い茶色の線（長い記憶が 0 に落ちる高さ）
  // 記憶の値の狭い窓（高さで数 cm、浜の上で 20〜30 cm 幅）にして、ノイズで途切れさせる
  float trace = 1.0 - smoothstep(0.004, 0.014, abs(base - 0.03));
  if (trace > 0.0) {
    trace *= smoothstep(0.4, 0.65, islVnoise(xz * 1.9 + 4.0));
    alb *= mix(vec3(1.0), vec3(0.86, 0.80, 0.72), 0.6 * trace);
  }

#ifdef ISL_SAND_FX
  // ---- 遡上の上端に残る泡（世界に固定。12 s で弾けて消える。斑に 50 %）
  if (dt > 0.001 && dt < 40.0 && sLast < 0.22) {
    // 新しい泡でもレースの半分ほど（1 = 一面の泡）。最後の波の届いた上端の数 cm の高さだけ
    float life = 0.5 * exp(-dt / 12.0) * (1.0 - smoothstep(0.06, 0.22, sLast));
    float patchy = smoothstep(0.4, 0.6, islVnoise(xz * 0.45 + 9.0));
    float fo = islFoam(xz, life) * patchy;
    alb = mix(alb, vec3(0.80), fo);
    rough = mix(rough, 0.35, fo);
  }
#endif

  // ---- 漂着物の帯（露出度 E ≥ 0.6 の浜。切れ目は G の小物と同じ islWrackMask）
  float w1 = 0.0, w2 = 0.0;
  float wm = smoothstep(0.5, 0.7, E) * step(WRACK_H - 0.3, H) * step(H, WRACK_H2 + 0.3);
  if (wm > 0.0) wm *= islWrackMask(xz);
  if (wm > 0.0) {
    // 帯の幅（高さで ±0.012〜0.04 m）を揺らし、帯に沿って塊に切る（長さ 0.3〜1.5 m の塊と隙間）
    float wn = 0.7 + 0.6 * islVnoise(xz * 1.7 + 5.0);
    float clump = smoothstep(0.32, 0.62, 0.65 * islVnoise(xz * 1.3 + 2.0) + 0.35 * islVnoise(xz * 4.1 + 9.0));
    w1 = (1.0 - smoothstep(0.012, 0.04, abs(H - islWrackH(xz)) * wn)) * wm * clump;
    w2 = (1.0 - smoothstep(0.02, 0.06, abs(H - islWrackH2(xz)) * wn)) * wm * 0.5;
  }
  // ---- 腐植（植生の線の内側・樹冠と低木の下）と漂着物の帯は shells の質感を使う
  float wS = max(max(w1, w2), humus);
  if (wS > 0.001) {
    IslTile tS = islTile(uvS, 7.7);
    vec3 sh = islArr(uSandColor, ISL_LS, uvS, tS, gxS, gyS, vec4(ISL_MU_SHELLS, 1.0)).rgb / ISL_MU_SHELLS;
    float sl = islLum(sh);
    vec3 shellAlb = ISL_DRY * 0.82 * max(mix(vec3(sl), sh, 0.5), vec3(0.0));
    if (w1 > 0.0) {
      vec3 stain = shellAlb * vec3(0.85 * 1.05, 0.85, 0.85 * 0.95);      // 有機物のしみ（×0.85、+5 % の赤み）
      vec3 stainWet = 0.4 * stain / (1.0 - 0.6 * stain) * 0.70;
      alb = mix(alb, mix(stain, stainWet, sqrt(g.wet)), 0.8 * w1);
      rough = mix(rough, 0.85, w1);
    }
    if (w2 > 0.0) alb = mix(alb, mix(shellAlb, vec3(0.66, 0.64, 0.60), 0.55), w2);   // 古い帯は白っぽく乾いている
    if (humus > 0.001) {
      vec3 hAlb = ISL_HUMUS * (0.72 + 0.28 * sl) * (1.0 + 0.15 * islFbm(xz / 3.0 + 5.0, 2));
      alb = mix(alb, hAlb, humus);
      rough = mix(rough, 0.92, humus);
    }
#ifdef ISL_GROUND_NORMAL
    vec3 ts = islDecN(islArr(uSandNormal, ISL_LS, uvS, tS, gxS, gyS, vec4(0.5)), 0.8);
    g.tn = normalize(mix(g.tn, ts, wS));
#endif
  }

  // ---- 水中の砂（水際で濡れた砂と繋がる）・海草・サンゴ片
  float uw = smoothstep(0.0, 0.3, g.zW);
  if (uw > 0.0) {
    alb = mix(alb, mix(wetAlb, dryAlb, 0.35), uw);
    vec4 cb = islCoastB(xz);
    if (cb.b > 0.02) {
      // サンゴ片: coral の輝度を 50 % の強さで掛ける。繰り返しの長さを 10 m のノイズで揺らす
      float sc = 2.0 * (1.0 + 0.2 * (2.0 * islVnoise(xz / 10.0 + 1.3) - 1.0));
      vec2 uvC = uvW / sc;
      IslTile tC = islTile(uvC, 5.3);
      float cl = islLum(islArr(uSandColor, ISL_LC, uvC, tC, gxW / sc, gyW / sc, vec4(vec3(ISL_LUM_CORAL), 1.0)).rgb) / ISL_LUM_CORAL;
      alb *= mix(1.0, clamp(cl, 0.25, 1.8), 0.5 * clamp(cb.b, 0.0, 1.0) * uw);
    }
    if (cb.g > 0.02) {
      // 縁はまばら（砂の隙間が増える）、内側は密。斑の縁を 1〜3 m のノイズで崩す
      float sg = smoothstep(0.1, 0.75, cb.g + 0.3 * islFbm(xz * 0.45 + 2.0, 3));
      sg *= mix(smoothstep(0.25, 0.75, islVnoise(xz * 2.1 + 6.0)), 1.0, smoothstep(0.35, 0.9, sg));
      alb = mix(alb, ISL_SEAGRASS * (0.75 + 0.5 * islVnoise(xz * 2.3 + 8.0)), 0.9 * sg * uw);
      rough = mix(rough, 0.7, sg * uw);
    }
#ifdef ISL_GROUND_NORMAL
    // 波の砂紋（λ 12 cm、山は汀線に平行。遡上が洗う所には無く、静水面から 0.25〜0.6 m の深さで現れる。画素の幅で消す）。
    // 位相は汀線の楕円（58 × 32 m）の座標 ρ から作る（頂点で補間した sdf の等値線は三角形ごとに折れ、砂紋が V 字に折れる）
    float fade = (1.0 - smoothstep(0.02, 0.045, fw)) * smoothstep(0.25, 0.6, -H) * (1.0 - smoothstep(4.0, 8.0, -H));
    if (fade > 0.0) {
      vec2 e = xz / vec2(58.0, 32.0);
      float rho = max(length(e), 1e-3);
      vec2 gr = vec2(e.x / 58.0, e.y / 32.0) / rho;          // ∇ρ
      float L = 1.0 / max(length(gr), 1e-5);
      float ph = 52.36 * (rho - 1.0) * L + 3.0 * islFbm(xz / 1.5 + 4.4, 2);
      float a = 0.009 * fade * (0.55 + 0.45 * islVnoise(xz * 0.5 + 6.0));
      float dh = a * 52.36 * (cos(ph) + 0.25 * cos(2.0 * ph + 1.0));
      g.grad += dh * gr * L;
    }
#endif
  }

  g.alb = clamp(alb, vec3(0.0), vec3(0.95));
  g.rough = clamp(rough, 0.05, 1.0);
  return g;
}

vec3 islSandAlbedo(vec2 xz, float H, vec3 coast, out float rough, out float film){
  IslGround g = islGround(vec3(xz.x, H, xz.y), coast);
  rough = g.rough;
  film = g.film;
  return g.alb;
}
`

/** 共有の配列テクスチャと、流れる砂の移動量（同じ参照を全材質で共有する） */
const driftValue = new Vector2()
export const SAND_UNIFORMS: {
  uSandColor: IUniform<DataArrayTexture | null>
  uSandNormal: IUniform<DataArrayTexture | null>
  uSandArm: IUniform<DataArrayTexture | null>
  /** 風に沿った座標（/DRIFT_ALONG）の移動量。描くたびに時計の abs から求める（周期 256 のノイズに合わせて折り返す） */
  uSandDrift: IUniform<Vector2>
} = {
  uSandColor: { value: null },
  uSandNormal: { value: null },
  uSandArm: { value: null },
  uSandDrift: {
    get value(): Vector2 {
      return driftValue.set(0, scrollOf(DRIFT_SPEED / DRIFT_ALONG, 256, worldTime.abs))
    },
    set value(_v: Vector2) {
      // 時計から求めるので書き込みは無視する
    },
  },
}

/** 配列テクスチャを入れる（Terrain の材質・G のスカートが呼ぶ。undefined の項目は変えない） */
export function bindSandArrays(a: {
  color?: DataArrayTexture | null
  normal?: DataArrayTexture | null
  arm?: DataArrayTexture | null
}): void {
  if (a.color !== undefined) SAND_UNIFORMS.uSandColor.value = a.color
  if (a.normal !== undefined) SAND_UNIFORMS.uSandNormal.value = a.normal
  if (a.arm !== undefined) SAND_UNIFORMS.uSandArm.value = a.arm
}

export const SAND_CHUNK: GlslChunk = {
  uniforms: ['uGroundMask', 'uHiXf', 'uCoastB', 'uCoastXf'],
  bind: SAND_UNIFORMS as unknown as Record<string, IUniform>,
  fragment: FRAGMENT,
}
