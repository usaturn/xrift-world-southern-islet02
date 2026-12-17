/**
 * 海の材質の GLSL（Spec §5.C）。MeshPhysicalMaterial の `#include <…>` の境目にだけ差し込む。
 *
 * 頂点: Gerstner（uGW・uGP、格子の間隔 sp で短い波を消し、消した傾きの分散を varying で渡す）
 *   + 近岸 ocShore（砕波列・礁嶺の唇・遡上面）。coastA は頂点だけで読み、(H, sdf, Ta, Tas) を varying で渡す。
 *   high は ocShore を 2 回余分に呼んで近岸の法線を差分で求める。
 * 断片: 細かい傾き（傾きの表、LEAN の分散を粗さへ）、Fresnel、泡（islFoamBG、寿命の max を 1 回だけ溶かす）、
 *   濁り（拡散の色と不透明さ）、水の体の不透明さ aBody と内側の散乱、波頭の透過光、遡上面の縁のアルファ、
 *   人の周りの水の輪、空気遠近 → 遠くの海、裏面（水の中から見上げた面）。
 *
 * 時間は uTime・uSwTime だけ。位相・移動量は CPU（phaseOf・scrollOf）で求めて uniform で渡す。
 */
import { quantizeOmega } from '../clock'
import { glslFloat } from '../glsl/globals.glsl'
import { SLOPE_MAX, SLOPE_RMS } from './textures'
import { OC } from './waves'

/** 人の周りの輪: 波長 0.25 m の毛管重力波 */
const RING_K = (2 * Math.PI) / 0.25
const RING_C = Math.sqrt(9.81 / RING_K + 7.3e-5 * RING_K)
const RING_W = quantizeOmega(RING_K * RING_C)

/** 材質の defines（ティアと波の数） */
export function oceanDefines(o: { waves: number; high: boolean; env: boolean }): Record<string, string | number> {
  const d: Record<string, string | number> = { NW: o.waves }
  if (o.high) d.OC_HIGH = ''
  if (!o.env) d.OC_NO_ENV = ''
  return d
}

const CONSTS = /* glsl */ `
#define OC_H0 ${glslFloat(OC.H0)}
#define OC_FRONT_S ${glslFloat(OC.FRONT_S)}
#define OC_TROUGH ${glslFloat(OC.TROUGH)}
#define OC_SHEET ${glslFloat(OC.SHEET)}
#define OC_LIFT ${glslFloat(OC.LIFT)}
#define OC_WADE_GAIN ${glslFloat(OC.WADE_GAIN)}
#define OC_WADE_CAP ${glslFloat(OC.WADE_CAP)}
#define OC_LIP_RISE ${glslFloat(OC.LIP_RISE)}
#define OC_LIP_FALL ${glslFloat(OC.LIP_FALL)}
#define OC_SLOPE_MAX ${glslFloat(SLOPE_MAX)}
#define OC_SLOPE_VAR ${glslFloat(SLOPE_RMS * SLOPE_RMS)}
#define OC_RING_K ${glslFloat(RING_K)}
#define W_RING ${glslFloat(RING_W)}
varying vec4 vOcA;   // (H, sdf, Ta, Tas)
varying vec4 vOcB;   // (E, 上流の礁嶺の水深, 格子の間隔 sp, 消した Gerstner の傾きの分散)
varying vec4 vOcC;   // (Gerstner の高さ / 0.35, ヤコビアン, 遡上の向き xz)

// 砕波列の波 k を求める。tau = この点を波 k の山が通ってからの秒数（−wr〜T−wr）、T = 波 k の周期、amp = 波 k の振幅
void ocBore(float c, float wr, out float tau, out float T, out float amp){
  float cc = c + wr;
  int k = swFind(mod(cc, SW_CYCLE)) + (cc >= SW_CYCLE ? SW_TABLE : 0);
  vec4 b0 = swBore(k), b1 = swBore(k + 1);
  tau = c - b0.x; T = b1.x - b0.x; amp = b0.z;
}
// 波形: 山の前は時間 wr で 0 → 1（m = 0 で正弦、1 で切り立った前面）、後ろは谷へ。谷で 0 なので波の切り替えで跳ばない
float ocShape(float tau, float wr, float T, float m){
  if (tau < 0.0) return 0.5 + 0.5 * cos(3.14159265 * tau / wr);
  float x = clamp(tau / max(T - wr, 0.5), 0.0, 1.0);
  return mix(0.5 + 0.5 * cos(3.14159265 * x), 1.0 - x, m);
}
// 礁嶺の砕波: 唇の波 k（山の 0.6 s 前から）と前の波。Hk = H0·amp·SHOAL が 0.78·礁嶺の水深を超えると砕ける
void ocReef(float c, float cd, out float age, out float Hk, out float broke, out float agePrev, out float brokePrev){
  float cc = c + OC_LIP_RISE;
  int k = swFind(mod(cc, SW_CYCLE)) + (cc >= SW_CYCLE ? SW_TABLE : 0);
  vec4 b0 = swBore(k), bp = swBore(k - 1);
  age = c - b0.x; agePrev = c - bp.x;
  Hk = REEF_H0 * b0.z * REEF_SHOAL;
  float thr = REEF_BREAK * max(cd, 0.05);
  broke = cd > 0.0 ? smoothstep(0.95, 1.1, Hk / thr) : 0.0;
  brokePrev = cd > 0.0 ? smoothstep(0.95, 1.1, REEF_H0 * bp.z * REEF_SHOAL / thr) : 0.0;
}
`

// smoothstep は端を逆に渡さない（GLSL ES では未定義。1 − smoothstep(小, 大, x) と書く）
export const VERTEX_PRELUDE = /* glsl */ `
${CONSTS}
// 近岸の水位（静水面からの m）。砕波列（Green の法則・砕波指標 0.78）+ 礁嶺の唇、汀線の近くで遡上面へ寄せる
float ocShore(vec2 xz, float sp, out vec4 ca, out vec4 cb){
  ca = islCoastA(xz);
  cb = islCoastB(xz);
  if (ca.y < -290.0) return 0.0;
  float H = ca.x, E = cb.x, h = max(-H, 0.0);
  float c = mod(uSwTime - ca.z, SW_CYCLE);
  float Hg = OC_H0 * E * pow(2.0 / max(h, 0.02), 0.25);
  float Hl = min(Hg, REEF_BREAK * h);
  float brk = smoothstep(0.75, 1.05, Hg / max(REEF_BREAK * h, 1e-3));
  float m = max(brk, (1.0 - smoothstep(0.6, 2.0, h)));
  float wf = max(OC_FRONT_S, 1.5 * sp / sqrt(9.81 * max(h, 0.05)));
  float wr = mix(0.5 * SW_T_MEAN, wf, m);
  float tau, T, amp; ocBore(c, wr, tau, T, amp);
  // 立ち入りの壁の外 4 m・内側 3 m（高さで近似）は振幅 0.6 倍・山 +0.12 m まで
  float wz = smoothstep(-1.5, -1.2, H) * (1.0 - smoothstep(-0.6, -0.35, H));
  float etaT = Hl * (amp * mix(1.0, OC_WADE_GAIN, wz) * ocShape(tau, wr, T, m) - OC_TROUGH) * (1.0 - smoothstep(5.0, 9.0, h));
  etaT = min(etaT, mix(1e3, OC_WADE_CAP, wz));
  float cd = cb.w * 2.0, lip = 0.0;
  if (cd > 0.0) {
    float age, Hk, broke, agePrev, brokePrev;
    ocReef(c, cd, age, Hk, broke, agePrev, brokePrev);
    float hump = age < 0.0 ? smoothstep(-OC_LIP_RISE, 0.0, age) : 1.0 - smoothstep(0.0, OC_LIP_FALL, age);
    lip = 0.5 * Hk * hump * broke * (1.0 - smoothstep(cd + 0.15, cd + 1.2, h));
  }
  float wS = smoothstep(-3.0, -0.8, ca.y);
  if (wS <= 0.0) return etaT + lip;
  float u; int k;
  float R = swRunup(ca.w, E, xz, u, k);
  float hs = max(abs(xz.x), abs(xz.y)) < COAST_HI_HALF - 0.5 ? islHeightHi(xz) : H;
  float etaS = min(R, max(hs, 0.0) + OC_SHEET + 0.12 * exp(-max(u, 0.0) / 0.05));
  return mix(etaT + lip, etaS, wS) + OC_LIFT * wS;
}
`

/** `#include <beginnormal_vertex>` を置き換える（objectNormal を作り、変位 ocDisp を求める） */
export const VERTEX_MAIN = /* glsl */ `
vec3 ocWp = (modelMatrix * vec4(position, 1.0)).xyz;
vec2 ocXZ = ocWp.xz;
float ocSp = uOcGrid.y * (length(position.xz) + uOcGrid.x);
vec4 ocCa, ocCb;
float ocEta = ocShore(ocXZ, ocSp, ocCa, ocCb);
float ocDepth = max(-ocCa.x, 0.0);
// Gerstner（格子の間隔より短い波を消し、消した傾きの分散を粗さへ）
vec3 ocG = vec3(0.0);
vec3 ocN = vec3(0.0, 1.0, 0.0);
float ocVar = 0.0, ocJxx = 1.0, ocJzz = 1.0, ocJxz = 0.0;
float ocWD = smoothstep(1.5, 7.0, ocDepth);
for (int i = 0; i < NW; i++) {
  vec2 d = uGW[i].xy; float k = uGW[i].z, A = uGW[i].w * uOcGrid.z;
  float keep = smoothstep(4.0 * ocSp, 8.0 * ocSp, uGP[i].z);
  ocVar += 0.5 * k * k * A * A * (1.0 - keep) * ocWD;
  A *= keep * ocWD;
  float th = k * dot(d, ocXZ) - uGP[i].x, c = cos(th), s = sin(th), Q = uGP[i].y;
  ocG.xz += Q * A * d * c; ocG.y += A * s;
  ocN.xz -= d * k * A * c; ocN.y -= Q * k * A * s;
  float qs = Q * k * A * s;
  ocJxx -= qs * d.x * d.x; ocJzz -= qs * d.y * d.y; ocJxz -= qs * d.x * d.y;
}
#ifdef OC_HIGH
float ocE = max(0.3, 0.5 * ocSp);
vec4 ocCaX, ocCbX, ocCaZ, ocCbZ;
float ocEx = ocShore(ocXZ + vec2(ocE, 0.0), ocSp, ocCaX, ocCbX);
float ocEz = ocShore(ocXZ + vec2(0.0, ocE), ocSp, ocCaZ, ocCbZ);
vec2 ocGr = vec2(ocEx - ocEta, ocEz - ocEta) / ocE;
vec2 ocNs = vec2(ocCaX.y - ocCa.y, ocCaZ.y - ocCa.y);
#else
vec2 ocGr = vec2(0.0);
vec2 ocNs = WAVE_DIR;
#endif
vec3 objectNormal = normalize(vec3(ocN.x - ocGr.x, ocN.y, ocN.z - ocGr.y));
vec3 ocDisp = vec3(ocG.x, ocG.y + ocEta, ocG.z);
vOcA = ocCa;
vOcB = vec4(ocCb.x, ocCb.w * 2.0, ocSp, ocVar);
vOcC = vec4(ocG.y / 0.35, ocJxx * ocJzz - ocJxz * ocJxz, normalize(ocNs + vec2(1e-6, 0.0)));
`

/** `#include <begin_vertex>` を置き換える */
export const VERTEX_BEGIN = /* glsl */ `vec3 transformed = position + ocDisp;`

export const FRAGMENT_PRELUDE = /* glsl */ `
${CONSTS}
vec3 oNw = vec3(0.0, 1.0, 0.0);
float oRough = 0.1, oFoam = 0.0, oAlpha = 1.0, oF = 0.02, oSpecMul = 1.0, oSig = 0.05;
vec3 oEmis = vec3(0.0), oBackCol = vec3(0.0);
bool oBack = false;
// 細かい傾きの 1 層（high は ±25° 回した 2 回を平均して 1/√2 倍、low は 1 回）。s は世界の傾き、v は LEAN の分散
void ocLayer(vec2 xz, vec2 gx, vec2 gy, float L, vec4 ofs, float w, inout vec2 s, inout float v){
  float iL = 1.0 / L;
#ifdef OC_HIGH
  const mat2 Rp = mat2(0.906308, 0.422618, -0.422618, 0.906308);
  const mat2 Rm = mat2(0.906308, -0.422618, 0.422618, 0.906308);
  vec4 tA = textureGrad(uOcSlope, Rp * xz * iL + ofs.xy, Rp * gx * iL, Rp * gy * iL);
  vec4 tB = textureGrad(uOcSlope, Rm * xz * iL + ofs.zw, Rm * gx * iL, Rm * gy * iL);
  vec2 sA = (tA.rg - 0.5) * (2.0 * OC_SLOPE_MAX), sB = (tB.rg - 0.5) * (2.0 * OC_SLOPE_MAX);
  vec2 mA = tA.ba * OC_SLOPE_MAX, mB = tB.ba * OC_SLOPE_MAX;
  float vA = max(mA.x * mA.x - sA.x * sA.x, 0.0) + max(mA.y * mA.y - sA.y * sA.y, 0.0);
  float vB = max(mB.x * mB.x - sB.x * sB.x, 0.0) + max(mB.y * mB.y - sB.y * sB.y, 0.0);
  // 表の向きへ回した参照の傾きを世界へ戻す（Rp の逆は Rm）
  s += w * 0.70710678 * (Rm * sA + Rp * sB);
  v += w * w * 0.5 * (vA + vB);
#else
  vec4 t = textureGrad(uOcSlope, xz * iL + ofs.xy, gx * iL, gy * iL);
  vec2 sA = (t.rg - 0.5) * (2.0 * OC_SLOPE_MAX);
  vec2 mA = t.ba * OC_SLOPE_MAX;
  s += w * sA;
  v += w * w * (max(mA.x * mA.x - sA.x * sA.x, 0.0) + max(mA.y * mA.y - sA.y * sA.y, 0.0));
#endif
}
`

/** `#include <color_fragment>` の後。海の面の値をすべて求める */
export const FRAGMENT_SURFACE = /* glsl */ `
{
  vec3 W = vIslWorldPos;
  vec2 xz = W.xz;
  vec3 Vd = cameraPosition - W;
  float dist = length(Vd);
  vec3 V = Vd / max(dist, 1e-4);
  vec2 gx = dFdx(xz), gy = dFdy(xz);
  float H = vOcA.x, sdf = vOcA.y, Ta = vOcA.z, Tas = vOcA.w;
  float E = vOcB.x, cd = vOcB.y, sp = vOcB.z, varG = vOcB.w;
  vec3 nM = normalize((vec4(vNormal, 0.0) * viewMatrix).xyz);
  float inHi = step(max(abs(xz.x), abs(xz.y)), COAST_HI_HALF - 0.5);
  float hb = mix(H, islHeightHi(xz), inHi);
  float h = max(-H, 0.0);
  float wS = smoothstep(-3.0, -0.8, sdf);
  float dW = max(W.y - OC_LIFT * wS - hb, 0.0);
  // ---- 遡上（汀線の近くだけ。断片ごとに求め直し、縁の形は三角形ではなくこの R で決める）
  float R = 0.0, u = 1.0, tSince = -1.0, upr = 0.0, covered = 0.0, ampS = 0.0, Ds = SW_T_MEAN;
  float depthE = dW, edgeA = 1.0, lifeSheet = 0.0, lifeEdge = 0.0;
  if (wS > 0.0) {
    int ks;
    R = swRunup(Tas, E, xz, u, ks);
    vec4 b0s = swBore(ks);
    ampS = b0s.z; Ds = b0s.y;
    float A0 = swA(b0s, E, xz);
    float qIn = clamp((hb - SW_RMIN * E) / max(A0, 1e-3), 0.0, 1.0);
    tSince = (u - SW_PU * (1.0 - sqrt(1.0 - qIn))) * Ds;
    upr = 1.0 - smoothstep(SW_PU, SW_PU + 0.1, u);
    depthE = mix(dW, R - hb, wS);
    float nEdge = 0.65 * islVnoise(xz * 7.0) + 0.35 * islVnoise(xz * 19.0 + 7.3);
    edgeA = smoothstep(0.0, 0.004, depthE + 0.012 * (nEdge - 0.5));
    covered = step(0.0, R - hb);
    // 遡上: 先端の 0.3〜0.5 m は厚い泡（τ 0.35 s）、後ろは流れの向きに伸びた筋のレース（τ 2.5 s）。
    // 引き波: 残った泡が網目になって沖へ流れる（τ 1.5 s）
    vec2 fl = vec2(dot(xz, vOcC.zw), dot(xz, vec2(-vOcC.w, vOcC.z)));
    float streak = smoothstep(0.3, 0.7, islVnoise(fl * vec2(0.9, 3.2) + 3.1));
    float ts = max(tSince, 0.0);
    float lifeUp = max(0.95 * exp(-ts / 0.35), (0.30 + 0.22 * streak) * exp(-ts / 2.5));
    float lifeDown = (0.30 + 0.16 * streak) * exp(-max(u - SW_PU, 0.0) * Ds / 1.5);
    lifeSheet = wS * covered * mix(lifeDown, lifeUp, upr);
    lifeEdge = wS * exp(-max(depthE, 0.0) / 0.03) * mix(0.6, 1.0, upr) * (swColliding(Tas) ? 1.5 : 1.0);
  }
  float c = mod(uSwTime - Ta, SW_CYCLE);
  // ---- 砕波列の砕ける波（水深 0.7 m より浅い所だけ。頂点と同じ式）
  float brk = 0.0, boreH = 0.0, tau = 1e3, Tb = SW_T_MEAN, wf = OC_FRONT_S;
  if (h < 0.7 && wS < 1.0) {
    float Hg = OC_H0 * E * pow(2.0 / max(h, 0.02), 0.25);
    float Hl = min(Hg, REEF_BREAK * h);
    brk = smoothstep(0.75, 1.05, Hg / max(REEF_BREAK * h, 1e-3));
    float mB = max(brk, (1.0 - smoothstep(0.6, 2.0, h)));
    wf = max(OC_FRONT_S, 1.5 * sp / sqrt(9.81 * max(h, 0.05)));
    float wr = mix(0.5 * SW_T_MEAN, wf, mB);
    float amp; ocBore(c, wr, tau, Tb, amp);
    boreH = Hl * amp * (1.0 - wS);
  }
  float lifeBore = brk * smoothstep(0.03, 0.10, boreH) * (tau < 0.0 ? smoothstep(-0.6 * wf, 0.0, tau) : exp(-tau / 2.5));
  // ---- 礁嶺の砕波と白波（上流 40 m 以内に礁嶺がある所だけ）
  float lifeReef = 0.0, Hb = 0.0;
  if (cd > 0.0) {
    float age, Hk, broke, agePrev, brokePrev;
    ocReef(c, cd, age, Hk, broke, agePrev, brokePrev);
    Hb = min(Hk, REEF_BREAK * cd);
    float Ir = smoothstep(0.3, 0.6, Hb / max(h, 0.05));
    float onCrest = (1.0 - smoothstep(cd + 0.15, cd + 1.2, h));
    lifeReef = Ir * max(broke * (age < 0.0 ? smoothstep(-OC_LIP_RISE, 0.0, age) * onCrest : exp(-age / 6.0)), brokePrev * exp(-agePrev / 6.0));
#ifdef OC_HIGH
    // ラグーンに残る筋（波の向きに長い斑、流れに乗る）
    vec2 pd = xz - uOcDrift.xy;
    vec2 pr = vec2(dot(pd, WAVE_DIR), dot(pd, vec2(-WAVE_DIR.y, WAVE_DIR.x)));
    float st = islVnoise(pr * vec2(1.0 / 21.0, 1.0 / 4.5));
    lifeReef = max(lifeReef, 0.32 * smoothstep(0.55, 0.85, st) * smoothstep(0.08, 0.3, Hb / max(h, 0.05)));
#endif
  }
  // ---- 泡の寿命（τ: 砕ける面と後ろ 2.5 s、礁の白波 6 s、引き波のレース 1.5 s）
  float life = max(max(lifeBore, lifeReef), max(lifeSheet, lifeEdge));
#ifdef OC_HIGH
  // Gerstner の白波（ヤコビアン）
  life = max(life, 0.85 * (1.0 - smoothstep(0.18, 0.40, vOcC.y)));
#endif
  // ---- 人の周りの水の輪（VR 中は切る）
  vec2 wsl = vec2(0.0);
  if (uDetail > 0.5) {
    // cos(k·r − ω·t) = cos(k·r)·cos(ω·t) + sin(k·r)·sin(ω·t)。ω は quantizeOmega で丸めた値
    float rS = sin(W_RING * uTime), rC = sin(W_RING * uTime + 1.5707963);
    for (int i = 0; i < 4; i++) {
      vec4 wd = uWaders[i];
      if (wd.w < 0.5) continue;
      vec2 d = xz - wd.xy;
      float r = length(d);
      if (r > 3.5) continue;
      float spd = clamp(wd.z, 0.0, 1.5);
      float deep = smoothstep(0.1, 0.2, dW);
      float a = spd * exp(-r / 1.5) * deep;
      float kr = OC_RING_K * r;
      wsl += d / max(r, 1e-3) * (0.32 * a * (cos(kr) * rC + sin(kr) * rS) * smoothstep(0.18, 0.3, r));
      float ring = smoothstep(0.22, 0.27, r) * (1.0 - smoothstep(0.31, 0.38, r));
      life = max(life, ring * 0.6 * min(spd, 1.0) * step(0.1, dW));
    }
  }
  // ---- 泡の模様（遡上面では水と一緒に動き、ほかは流れに乗る）
  vec2 xzF = xz - mix(uOcDrift.xy, vOcC.zw * (R * 10.0), wS);
  vec2 fgx = dFdx(xzF), fgy = dFdy(xzF);
  float bub = 0.0, foam = 0.0;
  if (life > 0.003) foam = islFoamBG(xzF, fgx, fgy, life, bub);
  oFoam = clamp(foam, 0.0, 1.0) * edgeA;
  // ---- 細かい傾き（150 m より先は引かない）
  float calm = mix(0.3, 1.0, smoothstep(0.0, 0.3, dW));
  float f12 = 1.0 - smoothstep(100.0, 150.0, dist);
  float f3 = (1.0 - smoothstep(8.0, 30.0, dist)) * step(0.5, uDetail);
  vec2 sd = vec2(0.0);
  float vRes = 0.0;
  if (dist < 150.0) {
    ocLayer(xz, gx, gy, 9.0, uSlOfs0, 0.70 * f12, sd, vRes);
    ocLayer(xz, gx, gy, 2.7, uSlOfs1, 0.50 * f12, sd, vRes);
#ifdef OC_HIGH
    if (uDetail > 0.5) ocLayer(xz, gx, gy, 0.55, uSlOfs2, 0.45 * f3 * f12, sd, vRes);
#endif
  }
#ifdef OC_HIGH
  float f3e = f3 * f12;
#else
  float f3e = 0.0;
#endif
  float vFade = OC_SLOPE_VAR * ((0.49 + 0.25) * (1.0 - f12) + 0.2025 * (1.0 - f3e));
  vec2 sm = -nM.xz / max(nM.y, 0.2);
  vec2 sTot = sm + (sd + wsl) * calm;
  oNw = normalize(vec3(-sTot.x, 1.0, -sTot.y));
  float base = mix(uOcRough.x, uOcRough.y, smoothstep(5.0, 80.0, dist));
  float sig2 = (base + vRes + vFade) * calm * calm + varG;
  oRough = clamp(pow(sig2, 0.25), 0.05, 0.62);
  oSig = sqrt(sig2);
  float NoV = clamp(dot(oNw, V), 0.0, 1.0);
  // 描き分けない傾き（σ）の分だけ、斜めに見たときの Fresnel を下げる（islFarSea と同じ近似）
  oF = 0.02 + 0.98 * pow(1.0 - clamp(NoV + 0.7 * oSig, 0.0, 1.0), 5.0);
  // ---- 濁り（遡上の直後と砕けた波の後ろ。引き波で澄む）
  float turbS = wS * covered * ampS * (tSince >= 0.0 ? exp(-tSince / 1.2) : 0.0) * upr * (1.0 - smoothstep(0.0, 0.25, dW));
  float turbB = brk * smoothstep(0.03, 0.10, boreH) * (tau >= 0.0 ? exp(-tau / (0.25 * Tb)) : smoothstep(-wf, 0.0, tau));
  float turb = clamp(max(turbS, turbB), 0.0, 1.0) * edgeA;
  // ---- 水の体
  float cosT = sqrt(max(1.0 - (1.0 - NoV * NoV) / 1.7769, 0.0));
  float path = dW / max(cosT, 0.15);
  float inDom = 1.0 - smoothstep(COAST_HALF - 16.0, COAST_HALF - 2.0, max(abs(xz.x), abs(xz.y)));
  float aBody = mix(1.0, smoothstep(18.0, 55.0, path), inDom);
  float cloud = mix(1.0, vIslSunCloud, 0.85);
  vec3 L = normalize(uSunDir);
  float crest = clamp(vOcC.x, 0.0, 1.0);
  float sssA = pow(clamp(dot(V, -L), 0.0, 1.0), 4.0) * pow(clamp(0.5 - 0.5 * dot(L, oNw), 0.0, 1.0), 3.0) * (0.5 + 2.5 * crest);
  vec3 sss = uSunColor * uSunIntensity * vec3(0.02, 0.16, 0.14) * (sssA + 0.03 * NoV * NoV) * vIslSunCloud * mix(0.3, 1.0, aBody);
  float clear = (1.0 - oF) * (1.0 - oFoam) * (1.0 - 0.6 * turb);
  oEmis = (uInscatter * aBody * cloud + sss) * clear * edgeA;
  float fb = 0.85 + 0.30 * bub;
  diffuseColor.rgb = vec3(0.80 * fb) * oFoam + vec3(0.55, 0.56, 0.50) * turb * (1.0 - oFoam);
  oAlpha = (oF + (1.0 - oF) * max(clamp(aBody + 0.6 * turb, 0.0, 1.0), oFoam)) * edgeA;
  oSpecMul = (1.0 - 0.85 * oFoam) * edgeA;
  // ---- 裏面（水の中から見上げた面）: 全反射の暗い青緑と Snell の窓
  if (!gl_FrontFacing) {
    oBack = true;
    vec3 dUp = -V;
    vec3 t = refract(dUp, -oNw, 1.333);
    float win = dot(t, t) > 0.0 ? smoothstep(0.0, 0.15, t.y) : 0.0;
    vec3 sky = islSkyLut(normalize(t + vec3(0.0, 1e-3, 0.0)));
    vec3 col = mix(vec3(0.02, 0.09, 0.10), sky * 0.85 + vec3(0.0, 0.02, 0.02), win);
    float fogU = 1.0 - exp(-0.12 * dist);
    oBackCol = mix(col, vec3(0.02, 0.10, 0.11), fogU);
  }
}
`

/** `#include <roughnessmap_fragment>` の後 */
export const FRAGMENT_ROUGHNESS = /* glsl */ `roughnessFactor = mix(oRough, 0.8, oFoam);`

/** `#include <normal_fragment_maps>` の後（裏面は向きを返す） */
export const FRAGMENT_NORMAL = /* glsl */ `normal = normalize((viewMatrix * vec4(oNw, 0.0)).xyz) * (gl_FrontFacing ? 1.0 : -1.0);`

/** `#include <emissivemap_fragment>` の後 */
export const FRAGMENT_EMISSIVE = /* glsl */ `totalEmissiveRadiance += oEmis;`

/**
 * `#include <lights_fragment_maps>` の後: 映り込み（環境の鏡面）を引き直す。
 * 描き分けない波の斜面は、地平線より下へ向く反射を他の波が隠す（遮蔽）ので、反射の向きを 1.4σ 持ち上げる
 * （islFarSea と同じ近似。遠くで映り込みが地平線より下の暗い色を拾って灰色になるのを防ぐ）。
 * 環境マップが無い端末は空の LUT の映り込み。
 */
export const FRAGMENT_IBL = /* glsl */ `
{
  vec3 Vw = normalize(cameraPosition - vIslWorldPos);
  vec3 Rw = reflect(-Vw, oNw);
  Rw.y = max(Rw.y, 0.0) + 1.4 * oSig;
  Rw = normalize(Rw);
#if defined(USE_ENVMAP) && defined(ENVMAP_TYPE_CUBE_UV)
  radiance = textureCubeUV(envMap, envMapRotation * Rw, oRough).rgb * envMapIntensity;
#elif defined(OC_NO_ENV)
  radiance += islSkyLut(Rw);
#endif
}
`

/** `#include <lights_fragment_end>` の後: 泡は鏡面反射をほとんど持たない */
export const FRAGMENT_LIGHTS_END = /* glsl */ `
reflectedLight.directSpecular *= oSpecMul;
reflectedLight.indirectSpecular *= oSpecMul;
`

/** `#include <opaque_fragment>` を置き換える: 事前乗算のアルファ、空気遠近、遠くの海、裏面 */
export const FRAGMENT_OUTPUT = /* glsl */ `
{
  vec4 oc = vec4(outgoingLight, oAlpha);
  if (oBack) {
    oc = vec4(oBackCol, 1.0);
  } else {
    vec3 Vd2 = vIslWorldPos - cameraPosition;
    float d2 = length(Vd2);
    float Tr = exp(-HAZE_BETA * d2);
    oc.rgb = oc.rgb * Tr + islAirlight(Vd2) * (1.0 - Tr) * oc.a;
    float far = smoothstep(1300.0, 1800.0, d2);
    if (far > 0.0) oc = mix(oc, vec4(islFarSea(Vd2 / d2, max(cameraPosition.y, 0.05)), 1.0), far);
  }
  if (oc.a < 0.002) discard;
  gl_FragColor = oc;
}
`
