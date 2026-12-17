/**
 * 泡（Spec §5.C）。C が書く。泡は透明になって消えるのではなく、弾けて穴が開き、残った所は白いまま縮む。
 *
 * float islFoam(vec2 xz, float life);                 // 泡の被覆 0〜1。life は 1 = 新しい、0 = 消えた。閾値で溶かす
 * float islFoamB(vec2 xz, float life, out float bub); // 同じ。bub = 泡の粒（輝度の ±15 % に使う）
 * float islFoamBG(vec2 xz, vec2 gx, vec2 gy, float life, out float bub);
 *                                                     // 微分を渡す版（gx = dFdx(xz)、gy = dFdy(xz) を分岐の外で求める）。
 *                                                     // 泡の無い所で参照を飛ばす分岐の中から呼べる
 * float islFoamLife(float age, float tau);            // exp(−age/τ)（age < 0 は 0）
 *
 * 模様は uWaterDetail の R（大きさのそろわない穴のあいだの泡の壁）と G（泡の粒）。A（滑らかな fbm）を 2 か所引いて
 * 座標を歪め（ドメインワープ）、大きな斑の濃さも変える。参照は 3 回（VR 中 uDetail = 0 はワープを切って 1 回）。
 * 模様の繰り返しは 3.3 m・9.9 m・6.6 m（公倍数 19.8 m）。漂う泡の移動量はこの倍数で折り返すと継ぎ目が出ない（FOAM_REPEAT）。
 * cover = smoothstep(1 − life − 0.06, 1 − life + 0.06, n): 新しい泡はほぼ全面が白く、古くなると穴が広がり、
 * 最後は壁の芯と泡の粒だけが残る。座標は世界に固定（漂う泡は呼び出し側が xz をずらす）。
 */
import type { GlslChunk } from './globals.glsl'

/** 泡の模様の繰り返し（3.3・9.9・6.6 m）の公倍数の 144 倍。漂う泡の移動量の折り返し（約 2.85 km） */
export const FOAM_REPEAT = 19.8 * 144

const FRAGMENT = /* glsl */ `
#define ISL_FOAM_TILE 3.3
float islFoamNG(vec2 xz, vec2 gx, vec2 gy, out float bub){
  vec2 w = vec2(0.0);
  float patchv = 0.5;
  if (uDetail > 0.5) {
    float a1 = textureGrad(uWaterDetail, xz * (1.0 / 9.9), gx * (1.0 / 9.9), gy * (1.0 / 9.9)).a;
    float a2 = textureGrad(uWaterDetail, xz * (1.0 / 6.6) + vec2(0.41, 0.73), gx * (1.0 / 6.6), gy * (1.0 / 6.6)).a;
    // 穴の形を少し崩す程度（±0.2 m）。大きくすると模様が渦を巻いて大理石のように見えた
    w = (vec2(a1, a2) - 0.5) * 0.12;
    patchv = a1;
  }
  vec4 t = textureGrad(uWaterDetail, xz * (1.0 / ISL_FOAM_TILE) + w, gx * (1.0 / ISL_FOAM_TILE), gy * (1.0 / ISL_FOAM_TILE));
  bub = t.g;
  // 大きな斑: 場所によって泡が早く消える。泡の粒は最後まで残る
  float n = t.r * (0.86 + 0.28 * patchv);
  return max(n, 0.9 * t.g);
}
float islFoamBG(vec2 xz, vec2 gx, vec2 gy, float life, out float bub){
  float l = clamp(life, 0.0, 1.0);
  float n = islFoamNG(xz, gx, gy, bub);
  // 遠くでは n がミップで平均される（約 0.4）ので、閾値の幅を広げて「穴の開いた割合」を被覆にする
  // （幅を広げないと、遠くの泡は寿命の途中で一斉に現れたり消えたりする）
  float fp = max(length(gx), length(gy)) * (256.0 / ISL_FOAM_TILE);
  float wd = mix(0.06, 0.36, smoothstep(1.5, 12.0, fp));
  return l <= 0.0 ? 0.0 : smoothstep(1.0 - l - wd, 1.0 - l + wd, n);
}
float islFoamB(vec2 xz, float life, out float bub){
  return islFoamBG(xz, dFdx(xz), dFdy(xz), life, bub);
}
float islFoam(vec2 xz, float life){
  float bub;
  return islFoamBG(xz, dFdx(xz), dFdy(xz), life, bub);
}
float islFoamLife(float age, float tau){ return age < 0.0 ? 0.0 : exp(-age / tau); }
`

export const FOAM_CHUNK: GlslChunk = {
  uniforms: ['uWaterDetail'],
  fragment: FRAGMENT,
}
