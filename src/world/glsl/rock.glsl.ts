/**
 * 石灰岩の色の帯（Spec §5.G）。G が書く。D の岩肌も使う。
 *
 * vec3 islRockAlbedo(vec3 wpos, vec3 nW, float lum, out float rough);
 *   線形の albedo を返し、rough に粗さを書く。
 *   - wpos: 世界座標、nW: 世界座標の法線（正規化済み）
 *   - lum: テクスチャの線形の輝度を、そのテクスチャの平均の輝度で割った値（平均が 1。ASSET_STATS の lumLinear で割る）。
 *     色はテクスチャの輝度だけを使い、石灰岩の基準 (0.42, 0.40, 0.36) の濃淡の地図にする（色と形の対応を保つ）。
 *
 * 高さの帯（露出度 E は coastB.r。海側を向く面ほど帯が高い。境はノイズで不揃い）:
 *   RMIN·E + 0.1 より下 … オリーブの藻 (0.10, 0.09, 0.06)
 *   RMAX·E + 0.3 まで   … 濡れた暗い灰色（×0.55、粗さ 0.25）
 *   その上 +1.6 m まで   … 黒い帯（シアノバクテリア (0.07, 0.07, 0.065)、粗さ 0.8。斑に付く）
 *   それより上           … 淡い灰色に 3 % の橙の地衣類の点 (0.55, 0.45, 0.25)
 * 窪み（lum の低い所）は少し暗く、帯の色も窪みに溜まる。
 *
 * 使う uniform は uCoastB・uCoastXf（このチャンクが宣言を要求する。coast feature が無い材質でも使える）。
 */
import type { GlslChunk } from './globals.glsl'

const FRAGMENT = /* glsl */ `
vec3 islRockAlbedo(vec3 wpos, vec3 nW, float lum, out float rough){
  float E = texture(uCoastB, (wpos.xz - uCoastXf.xy) * uCoastXf.z).r;
  E = max(E, 0.3);
  // 濃淡の地図（平均 1 の輝度 → 0.35〜1.6 倍、穴と割れ目は暗い）
  float l = clamp(lum, 0.0, 3.0);
  float shade = clamp(pow(l, 0.85), 0.3, 1.6);
  // 低い周波数の色むら（少し暖かい・冷たい）
  float lowA = islFbm(wpos.xz * 0.21 + wpos.y * 0.13, 3);
  float lowB = islFbm(wpos.xz * 0.9 + vec2(wpos.y * 0.7, 3.1), 2);
  vec3 lime = vec3(0.42, 0.40, 0.36) * (1.0 + 0.10 * lowA);
  lime *= vec3(1.0 + 0.03 * lowB, 1.0, 1.0 - 0.04 * lowB);
  // 海側を向く面ほど帯が高い（しぶき）
  vec2 hz = nW.xz;
  float sea = clamp(-dot(hz, WAVE_DIR), 0.0, 1.0) * (1.0 - abs(nW.y));
  float raise = (0.25 + 0.35 * sea) * E;
  float n1 = islFbm(wpos.xz * 0.55 + vec2(wpos.y * 0.3, 7.0), 3);
  float n2 = islFbm(wpos.xz * 1.7 + vec2(13.0, wpos.y), 3);
  float y = wpos.y;
  float algaeTop = SW_RMIN * E + 0.1 + 0.07 * n1;
  float wetTop = SW_RMAX * E + 0.3 + 0.14 * n1 + 0.5 * raise;
  float blackTop = wetTop + 1.6 + 0.35 * n2 + raise;
  // 上の淡い灰色と地衣類
  vec3 pale = mix(lime, vec3(0.50, 0.49, 0.46), 0.35) * shade;
  float lichenCell = islVnoise(wpos.xz * 38.0 + wpos.y * 21.0) * islVnoise(wpos.zx * 9.0 + 5.0 + wpos.y * 4.0);
  float lichen = smoothstep(0.52, 0.6, lichenCell) * smoothstep(-0.2, 0.4, nW.y + 0.5);
  pale = mix(pale, vec3(0.55, 0.45, 0.25) * (0.8 + 0.4 * lowB), lichen * 0.9);
  float roughPale = mix(0.82, 0.9, lichen);
  // 黒い帯（斑に付き、窪みに濃い）
  float blackCover = smoothstep(-0.25, 0.25, n2 + 0.35 - 0.6 * (shade - 1.0));
  vec3 black = mix(lime * shade * 0.5, vec3(0.07, 0.07, 0.065) * (0.8 + 0.4 * shade), blackCover);
  // 濡れた暗い灰色
  vec3 wet = lime * shade * 0.55;
  // オリーブの藻
  vec3 algae = vec3(0.10, 0.09, 0.06) * (0.75 + 0.5 * shade) * (1.0 + 0.2 * lowB);
  float wB = 0.12;
  float tPale = smoothstep(blackTop - wB, blackTop + wB, y);
  float tBlack = smoothstep(wetTop - wB, wetTop + wB, y);
  float tWet = smoothstep(algaeTop - 0.06, algaeTop + 0.06, y);
  vec3 col = mix(algae, wet, tWet);
  col = mix(col, black, tBlack);
  col = mix(col, pale, tPale);
  rough = mix(0.6, 0.25, tWet);
  rough = mix(rough, mix(0.55, 0.8, blackCover), tBlack);
  rough = mix(rough, roughPale, tPale);
  return col;
}
`

export const ROCK_CHUNK: GlslChunk = { uniforms: ['uCoastB', 'uCoastXf'], fragment: FRAGMENT }
