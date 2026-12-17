/**
 * 体積雲の GLSL（Spec §5.B の「雲の密度」）。雲のキューブのタイルの描画が使う。
 *
 * - 雲の層は地球の丸みを入れた殻（雲底 CLOUD_BASE 650 m〜塔の頂 CLOUD_TOWER 2800 m）。hf はその中の高さ 0..1。
 * - 被覆は天気のテクスチャ（islCoverageAt）。形は 3D ノイズ（1400 m で繰り返す）を風で移し、ゆっくり変化させる。
 * - 光: 太陽の向きへ段を倍々に延ばした光学的厚さ、Wrenninge の多重散乱のオクターブ、Schneider の入射の確率、
 *   空の LUT からの環境光。最後に雲までの空気遠近を掛け、事前乗算の色と被覆（a = 1 − 透過率）を返す。
 * - 必要な宣言: ATMOSPHERE_GLSL、WEATHER_GLSL、aerial の islSkyLut、uniform（uShape・uCloudOffset3・uCloudEvolve・
 *   uSunDir・uSunColor・uSunIntensity）、#define（CLOUD_STEPS・LIGHT_STEPS・LIGHT_STEP0・LIGHT_STEP_MUL・CLOUD_DETAIL）。
 */
import { SHAPE_TILE_M } from './weather'

/** 雲の消散係数（/m） */
export const CLOUD_SIGMA = 0.06
/** 雲頂の明るさの係数（日向の雲頂が日向の砂の 2〜3 倍になる） */
export const SUN_BOOST = 0.7
/** 雲の中を拡散して通る太陽の光の係数（雲底が雲頂より 15〜45 % 暗い、R2） */
export const CLOUD_DIFFUSE = 0.35
/** 雲を描く観測者の高さ（m）。キューブはカメラによらない（島の上の目の高さの代表） */
export const CLOUD_CAM_H = 2

export const CLOUDS_GLSL = /* glsl */ `
#define ISL_CLOUD_H (CLOUD_TOWER - CLOUD_BASE)
#define ISL_CLOUD_SIGMA ${CLOUD_SIGMA}
#define ISL_SHAPE_TILE ${SHAPE_TILE_M.toFixed(1)}
#define ISL_CLOUD_CAM_H ${CLOUD_CAM_H.toFixed(1)}
#define ISL_CLOUD_DIFFUSE ${CLOUD_DIFFUSE.toFixed(3)}

float islCloudDensity(vec3 p, float hf, bool hi){
  if (hf < 0.0 || hf > 1.0) return 0.0;
  float cov = islCoverageAt(p.xz);
  if (cov <= 0.01) return 0.0;
  float top = mix(0.72, 1.0, smoothstep(0.8, 0.95, cov));
  float th = mix(0.25, 1.0, cov) * top;
  float prof = smoothstep(0.0, 0.04, hf) * (1.0 - smoothstep(th * 0.45, th, hf));
  if (prof <= 0.0) return 0.0;
  vec3 q = (p + vec3(uCloudOffset3.x, 0.0, uCloudOffset3.y)) / ISL_SHAPE_TILE + vec3(0.0, -uCloudEvolve, 0.0);
  vec4 n = textureLod(uShape, q, 0.0);
  float wf = n.g * 0.625 + n.b * 0.25 + n.a * 0.125;
  float d = islRemap(islRemap(n.r, wf - 1.0, 1.0, 0.0, 1.0) * prof, 1.0 - cov * 0.85, 1.0, 0.0, 1.0);
  if (hi && d > 0.0){
    vec4 m = textureLod(uShape, q * 2.5 + 0.3, 0.0);
    float df = m.g * 0.625 + m.b * 0.25 + m.a * 0.125;
    d = islRemap(d, mix(1.0 - df, df, clamp(hf * 5.0, 0.0, 1.0)) * 0.45, 1.0, 0.0, 1.0);
  }
  // 縁を締める（積雲の水滴の境はくっきりしている。中の値はあまり変えずに、0 の近くの傾きを大きくする）
  return pow(clamp(d, 0.0, 1.0), 0.6);
}

// 太陽の向きの光学的厚さ（段は LIGHT_STEP0 m から LIGHT_STEP_MUL 倍ずつ。各段の中の位置を jitter でずらし、段の縞を消す）
float islCloudLightOD(vec3 p, float jitter){
  float od = 0.0, ls = LIGHT_STEP0, s0 = 0.0;
  for (int j = 0; j < LIGHT_STEPS; j++){
    vec3 lp = p + uSunDir * (s0 + ls * (0.5 + jitter));
    od += islCloudDensity(lp, (lp.y - CLOUD_BASE) / ISL_CLOUD_H, false) * ls;
    s0 += ls;
    ls *= LIGHT_STEP_MUL;
  }
  return od * ISL_CLOUD_SIGMA;
}

float islCloudPhase(float mu, float k){ return mix(islPhaseHG(mu, 0.8 * k), islPhaseHG(mu, -0.2 * k), 0.25); }

// 方位ごとに平均した空の放射輝度（仰角 elRad）
vec3 islSkyRing(float elRad){
  float c = cos(elRad), s = sin(elRad);
  return 0.25 * (islSkyLut(vec3(c, s, 0.0)) + islSkyLut(vec3(-c, s, 0.0)) + islSkyLut(vec3(0.0, s, c)) + islSkyLut(vec3(0.0, s, -c)));
}

// rgb = 雲の放射輝度（雲の中の減衰込み）、a = 雲の透過率。tMean は重み付きの平均の距離
vec4 islMarchClouds(vec3 dir, float jitter, out float tMean){
  tMean = 0.0;
  vec3 ro = vec3(0.0, ISL_RG + ISL_CLOUD_CAM_H, 0.0);
  if (dir.y < -0.01) return vec4(0.0, 0.0, 0.0, 1.0);
  float t0 = islRaySphere(ro, dir, ISL_RG + CLOUD_BASE).y;
  float t1 = islRaySphere(ro, dir, ISL_RG + CLOUD_TOWER).y;
  t1 = min(t1, t0 + 12000.0);
  if (t0 > 60000.0) return vec4(0.0, 0.0, 0.0, 1.0);
  float horizonness = 1.0 - clamp(dir.y * 4.0, 0.0, 1.0);
  float nSteps = floor(mix(float(CLOUD_STEPS), float(CLOUD_STEPS) * 1.75, horizonness));
  float dt = (t1 - t0) / nSteps;
  float t = t0 + dt * jitter;
  float mu = dot(dir, uSunDir);
  vec3 ambTop = islSkyRing(0.65) * 1.3;
  vec3 ambBot = islSkyRing(0.05) * 0.35;
  vec3 sunE = uSunColor * uSunIntensity;
  vec3 sunL = sunE * ${SUN_BOOST};
  vec3 L = vec3(0.0); float T = 1.0; float wsum = 0.0;
  for (int i = 0; i < CLOUD_STEPS * 2; i++){
    if (float(i) >= nSteps || T < 0.01) break;
    vec3 pp = ro + dir * t;
    float alt = length(pp) - ISL_RG;
    vec3 pw = vec3(pp.x, alt, pp.z);
    float hf = (alt - CLOUD_BASE) / ISL_CLOUD_H;
    float d = islCloudDensity(pw, hf, CLOUD_DETAIL > 0.5 && t < 25000.0);
    if (d > 0.002){
      float od = islCloudLightOD(pw, jitter - 0.5);
      float s = 0.0, a = 1.0, c = 1.0;
      for (int k = 0; k < 3; k++){ s += a * islCloudPhase(mu, c) * exp(-c * od); a *= 0.5; c *= 0.5; }
      // powder: 太陽に向いた外側の殻を少し暗くする（Schneider。逆光では掛けない）
      float powder = 1.0 - exp(-d * ISL_CLOUD_SIGMA * 120.0);
      s *= mix(1.0, powder, 0.5 * (1.0 - max(mu, 0.0)));
      float depthProb = 0.05 + pow(d, clamp(islRemap(hf, 0.3, 0.85, 0.5, 2.0), 0.5, 2.0));
      float vertProb = pow(clamp(islRemap(hf, 0.07, 0.14, 0.1, 1.0), 0.1, 1.0), 0.8);
      float ip = depthProb * vertProb * 2.2;
      // 雲の中を拡散して通ってきた太陽の光（厚い雲の底・陰の側の明るさ）。拡散透過 1/(1 + 0.75(1 − g)τ)、g ≈ 0.85
      vec3 diff = sunE * (ISL_CLOUD_DIFFUSE / ISL_PI) / (1.0 + 0.11 * od);
      vec3 S = sunL * s * 4.0 * ISL_PI * ip + diff + mix(ambBot, ambTop, clamp(hf * 1.3, 0.0, 1.0)) * (0.6 + 0.4 * hf);
      float Ts = exp(-d * ISL_CLOUD_SIGMA * dt);
      float w = T * (1.0 - Ts);
      L += S * w; wsum += w; tMean += t * w;
      T *= Ts;
    }
    t += dt;
  }
  tMean = wsum > 0.0 ? tMean / wsum : t0;
  return vec4(L, T);
}

// 雲の事前乗算の色（雲までの空気遠近込み）と被覆 a。sky はその向きの空の放射輝度
vec4 islCloudPremult(vec3 dir, vec3 sky, float jitter){
  float tm;
  vec4 cl = islMarchClouds(dir, jitter, tm);
  if (cl.a >= 0.999) return vec4(0.0);
  float muv = max(dir.y, 0.03);
  vec3 b0 = ISL_BETA_R * exp(-ISL_CLOUD_CAM_H / ISL_H_R);
  float m0 = (ISL_BETA_MS + ISL_BETA_MA) * ISL_MIE_SCALE * exp(-ISL_CLOUD_CAM_H / ISL_H_M);
  vec3 tau = b0 * ISL_H_R / muv * (1.0 - exp(-tm * muv / ISL_H_R)) + vec3(m0 * ISL_H_M / muv * (1.0 - exp(-tm * muv / ISL_H_M)));
  vec3 tauInf = b0 * ISL_H_R / muv + vec3(m0 * ISL_H_M / muv);
  vec3 frac = (1.0 - exp(-tau)) / max(1.0 - exp(-tauInf), vec3(1e-4));
  vec3 Tair = exp(-tau);
  float a = 1.0 - cl.a;
  return vec4(cl.rgb * Tair + sky * frac * a, a);
}
`
