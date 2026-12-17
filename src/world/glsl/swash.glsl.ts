/**
 * 遡上モデル（Spec §4.4）。TS の swash.ts と同じ式。
 * uSwTab[64] = (開始 S, 長さ D, 振幅 amp, 種 seed)、uSwBase[4] = 長い記憶の LUT 16 点、uSwTime = abs mod 480。
 */
import type { GlslChunk } from './globals.glsl'

const SRC = /* glsl */ `
vec4 swBore(int k){ int i = k & 63; vec4 b = uSwTab[i]; b.x += float((k - i) / 64) * SW_CYCLE; return b; }   // k は負でもよい
int swFind(float c){ int lo = 0, hi = 63;
  for (int s = 0; s < 6; s++){ int m = (lo + hi + 1) >> 1; if (uSwTab[m].x <= c) lo = m; else hi = m - 1; }
  return lo; }
float swShape(float u){ if (u <= 0.0 || u >= 1.0) return 0.0;
  float a = u < SW_PU ? 1.0 - u / SW_PU : (u - SW_PU) / (1.0 - SW_PU); return 1.0 - a * a; }
float swA(vec4 b, float E, vec2 xz){
  float lobe = islVnoise(xz / SW_LOBE_SCALE + vec2(b.w * 17.31, b.w * 31.73)) * 2.0 - 1.0;
  return (SW_RMAX - SW_RMIN) * E * b.z * (1.0 + SW_LOBE_AMP * lobe);
}
float swRunup(float Tas, float E, vec2 xz, out float u, out int k){
  float c = mod(uSwTime - Tas, SW_CYCLE); k = swFind(c);
  vec4 b0 = swBore(k), b1 = swBore(k - 1);
  u = (c - b0.x) / b0.y;
  return SW_RMIN * E + max(swA(b0, E, xz) * swShape(u), swA(b1, E, xz) * swShape((c - b1.x) / b1.y));
}
// 寄せる波と引き波がぶつかっている（波 k の開始から 0.2·D の間に、波 k−1 が引き波にある）
bool swColliding(float Tas){
  float c = mod(uSwTime - Tas, SW_CYCLE); int k = swFind(c);
  vec4 b0 = swBore(k), b1 = swBore(k - 1);
  float u1 = (c - b1.x) / b1.y;
  return (c - b0.x) < 0.2 * b0.y && u1 > SW_PU && u1 < 1.0;
}
// 高さ H の点が最後に水から出てからの秒数。0 = 水の下、1e4 = LOOKBACK 波のあいだ一度も覆われていない
float swDry(float Tas, float E, vec2 xz, float H){
  float c = mod(uSwTime - Tas, SW_CYCLE), rmin = SW_RMIN * E;
  if (H <= rmin) return 0.0;
  int k = swFind(c); float lastOut = -1e9;
  for (int j = 0; j < SW_LOOKBACK; j++){
    vec4 b = swBore(k - j); float q = (H - rmin) / swA(b, E, xz);
    if (q >= 1.0) continue;
    float s = sqrt(1.0 - q);
    float tIn = b.x + b.y * SW_PU * (1.0 - s), tOut = b.x + b.y * (SW_PU + (1.0 - SW_PU) * s);
    if (c >= tIn && c <= tOut) return 0.0;          // 今覆われている（重なった波も含む）
    if (tOut < c) lastOut = max(lastOut, tOut);
  }
  return lastOut > -1e8 ? c - lastOut : 1e4;
}
// 長い記憶（τ_L = 120 s のポアソン平均）。hN = (H - RMIN·E) / ((RMAX - RMIN)·E)
float swBaseline(float hN){ float x = clamp(hN, 0.0, 1.2) / 1.2 * 15.0; int i = int(floor(x)); float f = x - float(i);
  int j = min(i + 1, 15);
  float a = uSwBase[i / 4][i % 4], b = uSwBase[j / 4][j % 4]; return mix(a, b, f); }
`

export const SWASH_CHUNK: GlslChunk = {
  uniforms: ['uSwTab', 'uSwBase', 'uSwTime'],
  vertex: SRC,
  fragment: SRC,
}
