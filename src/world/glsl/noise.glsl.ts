/**
 * 値ノイズ（Spec §4.3）。TS の noise.ts と同じ演算（uint のハッシュ、周期 256）。
 */
import type { GlslChunk } from './globals.glsl'

const SRC = /* glsl */ `
uint islHash2(ivec2 p){
  uint h = ((uint(p.x) & 255u) ^ 0x9e3779b9u) * 0x85ebca6bu ^ ((uint(p.y) & 255u) + 0x632be5abu) * 0xc2b2ae35u;
  h ^= h >> 15; h *= 0x2c1b3c6du; h ^= h >> 12; h *= 0x297a2d39u; h ^= h >> 15; return h;
}
float islVnoise(vec2 p){
  ivec2 i = ivec2(floor(p)); vec2 f = fract(p); f = f*f*(3.0 - 2.0*f);
  float a = float(islHash2(i)) / 4294967295.0, b = float(islHash2(i + ivec2(1,0))) / 4294967295.0;
  float c = float(islHash2(i + ivec2(0,1))) / 4294967295.0, d = float(islHash2(i + ivec2(1,1))) / 4294967295.0;
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
float islFbm(vec2 p, int oct){ float s = 0., a = 0.5, n = 0.; for (int i = 0; i < 6; i++){ if (i >= oct) break; s += a*(islVnoise(p)*2.-1.); n += a; p = p*2.03 + 17.1; a *= 0.5; } return s/n; }
float islFbmRing(float th, float freq, int oct){ return islFbm(freq * vec2(cos(th), sin(th)), oct); }
`

export const NOISE: GlslChunk = { vertex: SRC, fragment: SRC }
