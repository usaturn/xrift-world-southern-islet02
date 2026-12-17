/**
 * 右手系の三方向投影（Spec §4.3）。
 *
 * 面ごとの UV と接線（T）・従法線（B）。s は法線のその軸の符号（裏側の面は u を反転して右手系を保つ）:
 * - Y 面: uv = (s·x, −z)/scale、T = (s, 0, 0)、B = (0, 0, −1)   （+Y では uv = (x, −z)、T = +X、B = −Z）
 * - X 面: uv = (−s·z, y)/scale、T = (0, 0, −s)、B = (0, 1, 0)   （+X では uv = (−z, y)、T = −Z、B = +Y）
 * - Z 面: uv = (s·x, y)/scale、T = (s, 0, 0)、B = (0, 1, 0)    （+Z では uv = (x, y)、T = +X、B = +Y）
 * 法線の合成は Golus の whiteout blend。法線は view 空間の `normal` と mat3(viewMatrix) で行き来する。
 * 世界座標の (x, z) から T = +X・B = +Z と置くと左手系になり、nor_gl の緑が逆になる（凹凸が光と反対側から照らされる）。
 */
import type { GlslChunk } from './globals.glsl'

const SRC = /* glsl */ `
vec3 islViewToWorldN(vec3 nV){ return normalize(nV * mat3(viewMatrix)); }
vec3 islWorldToViewN(vec3 nW){ return normalize(mat3(viewMatrix) * nW); }
vec3 islTriWeights(vec3 nW){ vec3 w = pow(abs(nW), vec3(4.0)); return w / max(w.x + w.y + w.z, 1e-5); }
float islSgn(float v){ return v < 0.0 ? -1.0 : 1.0; }
vec2 islTriUvX(vec3 p, vec3 nW, float scale){ return vec2(-islSgn(nW.x) * p.z, p.y) / scale; }
vec2 islTriUvY(vec3 p, vec3 nW, float scale){ return vec2(islSgn(nW.y) * p.x, -p.z) / scale; }
vec2 islTriUvZ(vec3 p, vec3 nW, float scale){ return vec2(islSgn(nW.z) * p.x, p.y) / scale; }
// 接線空間の法線 t（-1..1）を whiteout で面の法線に重ね、世界座標の法線にする
vec3 islWhiteoutX(vec3 t, vec3 nW){ float s = islSgn(nW.x); vec3 T = vec3(0.0, 0.0, -s), B = vec3(0.0, 1.0, 0.0);
  vec3 b = vec3(t.xy + vec2(dot(nW, T), dot(nW, B)), abs(t.z) * nW.x); return T * b.x + B * b.y + vec3(b.z, 0.0, 0.0); }
vec3 islWhiteoutY(vec3 t, vec3 nW){ float s = islSgn(nW.y); vec3 T = vec3(s, 0.0, 0.0), B = vec3(0.0, 0.0, -1.0);
  vec3 b = vec3(t.xy + vec2(dot(nW, T), dot(nW, B)), abs(t.z) * nW.y); return T * b.x + B * b.y + vec3(0.0, b.z, 0.0); }
vec3 islWhiteoutZ(vec3 t, vec3 nW){ float s = islSgn(nW.z); vec3 T = vec3(s, 0.0, 0.0), B = vec3(0.0, 1.0, 0.0);
  vec3 b = vec3(t.xy + vec2(dot(nW, T), dot(nW, B)), abs(t.z) * nW.z); return T * b.x + B * b.y + vec3(0.0, 0.0, b.z); }
// 色（配列テクスチャの層 layer）
vec4 islTriSample(sampler2DArray tex, float layer, vec3 p, vec3 nW, float scale){
  vec3 w = islTriWeights(nW);
  return w.x * texture(tex, vec3(islTriUvX(p, nW, scale), layer))
       + w.y * texture(tex, vec3(islTriUvY(p, nW, scale), layer))
       + w.z * texture(tex, vec3(islTriUvZ(p, nW, scale), layer));
}
vec4 islTriSample(sampler2D tex, vec3 p, vec3 nW, float scale){
  vec3 w = islTriWeights(nW);
  return w.x * texture(tex, islTriUvX(p, nW, scale)) + w.y * texture(tex, islTriUvY(p, nW, scale)) + w.z * texture(tex, islTriUvZ(p, nW, scale));
}
// 法線（nor_gl、0..1 で格納）。strength で接線の傾きを弱める。世界座標の法線を返す
vec3 islTriNormal(sampler2DArray tex, float layer, vec3 p, vec3 nW, float scale, float strength){
  vec3 w = islTriWeights(nW);
  vec3 tx = texture(tex, vec3(islTriUvX(p, nW, scale), layer)).xyz * 2.0 - 1.0;
  vec3 ty = texture(tex, vec3(islTriUvY(p, nW, scale), layer)).xyz * 2.0 - 1.0;
  vec3 tz = texture(tex, vec3(islTriUvZ(p, nW, scale), layer)).xyz * 2.0 - 1.0;
  tx.xy *= strength; ty.xy *= strength; tz.xy *= strength;
  return normalize(w.x * islWhiteoutX(tx, nW) + w.y * islWhiteoutY(ty, nW) + w.z * islWhiteoutZ(tz, nW));
}
vec3 islTriNormal(sampler2D tex, vec3 p, vec3 nW, float scale, float strength){
  vec3 w = islTriWeights(nW);
  vec3 tx = texture(tex, islTriUvX(p, nW, scale)).xyz * 2.0 - 1.0;
  vec3 ty = texture(tex, islTriUvY(p, nW, scale)).xyz * 2.0 - 1.0;
  vec3 tz = texture(tex, islTriUvZ(p, nW, scale)).xyz * 2.0 - 1.0;
  tx.xy *= strength; ty.xy *= strength; tz.xy *= strength;
  return normalize(w.x * islWhiteoutX(tx, nW) + w.y * islWhiteoutY(ty, nW) + w.z * islWhiteoutZ(tz, nW));
}
`

export const TRIPLANAR_CHUNK: GlslChunk = { fragment: SRC }
