/**
 * 空気遠近・霞の色・遠くの海（Spec §5.B の 3・4）。B が書く。
 *
 * vec3 islAirlight(vec3 dir);                        // 霞の色 = その方位の地平線の空（空の LUT）
 * vec3 islAerial(vec3 col, vec3 wpos, vec3 camPos);  // col·T + islAirlight·(1 − T)、T = exp(−HAZE_BETA·d)
 * vec3 islFarSea(vec3 V, float camH);                // 地平線より下の遠い海
 *
 * 空の LUT（src/world/sky/atmosphere.ts が焼く）は絶対の放射輝度（大気上端の太陽放射 E_SUN_TOA を掛けた後）を持つので、
 * islSkyLut はそのまま場面の単位の放射輝度を返す。写像は u = 方位/2π + 0.5（方位 = atan(x, z)）、
 * v = 0.5 + 0.5·sign(緯度)·√(|緯度|/(π/2))。水平より下の行は水平の空と同じ値。
 */
import type { GlslChunk } from './globals.glsl'

const FRAGMENT = /* glsl */ `
// 空の LUT を向き dir で引く。u = 方位/2π + 0.5、v = 0.5 + 0.5·sign(緯度)·√(|緯度|/(π/2))
vec3 islSkyLut(vec3 dir){
  vec3 d = normalize(dir);
  float az = atan(d.x, d.z);
  float lat = asin(clamp(d.y, -1.0, 1.0));
  vec2 uv = vec2(az / ISL_TAU + 0.5, 0.5 + 0.5 * sign(lat) * sqrt(abs(lat) / (0.5 * 3.14159265)));
  return texture(uSkyLut, uv).rgb;
}
vec3 islAirlight(vec3 dir){
  return islSkyLut(normalize(vec3(dir.x, 0.0, dir.z) + vec3(0.0, 1e-3, 0.0)));
}
vec3 islAerial(vec3 col, vec3 wpos, vec3 camPos){
  vec3 v = wpos - camPos;
  float T = exp(-HAZE_BETA * length(v));
  return col * T + islAirlight(v) * (1.0 - T);
}
vec3 islFarSea(vec3 V, float hc){
  float dip = sqrt(2.0 * max(hc, 0.01) / EARTH_R);
  float el = -V.y;
  vec3 hor = islAirlight(V);
  if (el <= dip) return hor;
  float d = hc / max(el - 0.5 * dip * dip / el, 1e-5);
  float sig = sqrt(0.003 + 0.00512 * WIND_SPEED);
  float mu = clamp(el + 0.7 * sig, 0.02, 1.0);
  float F = 0.02 + 0.98 * pow(1.0 - mu, 5.0);
  vec3 Rs = islSkyLut(normalize(vec3(V.x, el + 1.4 * sig, V.z)));
  vec3 Ls = F * Rs + (1.0 - F) * uDeepUpwell;
  float T = exp(-HAZE_BETA * d);
  return Ls * T + hor * (1.0 - T);
}
`

export const AERIAL_CHUNK: GlslChunk = {
  uniforms: ['uSkyLut', 'uESun', 'uDeepUpwell', 'uSunDir'],
  fragment: FRAGMENT,
}
