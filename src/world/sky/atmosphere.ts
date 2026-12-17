/**
 * 大気散乱の LUT（Spec §5.B の 1）。B が持つ。
 *
 * - Rayleigh・Mie・オゾンの単散乱（Hillaire 2020 の係数、Mie ×2.5 = 熱帯の海の霞）と、青みを付けた安価な多重散乱。
 * - LUT は「その向きの空の放射輝度」を絶対値（大気上端の太陽放射 E_SUN_TOA を掛けた後）で持つ。
 *   islSkyLut（aerial.glsl）を引く材質は、そのまま場面の単位の放射輝度として使える。
 * - 写像は u = 方位/2π + 0.5（方位は北 +Z から東 +X へ）、v = 0.5 + 0.5·sign(緯度)·√(|緯度|/(π/2))（地平線付近に解像度を寄せる）。
 *   水平より下の行は水平の空と同じ値にする（地平線より下はドームが遠くの海を描き、LUT は霞と映り込みの色にだけ使う）。
 * - GPU の焼き込み（半精度の描画先が使える端末）と、CPU の焼き込み（使えない端末。半精度の DataTexture は WebGL2 で
 *   線形補間で読める）を同じ式で持つ。
 */
import {
  BufferAttribute,
  BufferGeometry,
  ClampToEdgeWrapping,
  DataTexture,
  DataUtils,
  HalfFloatType,
  LinearFilter,
  Mesh,
  NoBlending,
  NoColorSpace,
  OrthographicCamera,
  RepeatWrapping,
  RGBAFormat,
  Scene,
  ShaderMaterial,
  WebGLRenderTarget,
  type Texture,
  type Vector3,
  type WebGLRenderer,
} from 'three'
import { E_SUN_TOA } from '../constants'

/** 大気の係数（調査の Parameters 表） */
export const ATMO = {
  RG: 6360e3,
  RT: 6460e3,
  BETA_R: [5.802e-6, 13.558e-6, 33.1e-6] as const,
  H_R: 8000,
  BETA_MS: 3.996e-6,
  BETA_MA: 0.444e-6,
  H_M: 1200,
  MIE_SCALE: 2.5,
  MIE_G: 0.8,
  BETA_O: [0.65e-6, 1.881e-6, 0.085e-6] as const,
  MS: 0.06,
  MS_TINT: [0.55, 0.85, 1.35] as const,
  /** LUT を焼く観測者の高さ（m） */
  OBS_H: 2,
} as const

const f = (v: number): string => (Number.isInteger(v) ? v.toFixed(1) : String(v))
const v3 = (a: readonly number[]): string => `vec3(${a.map(f).join(', ')})`

/** 大気の定数と関数（空の LUT・雲のキューブ・ドームが共有する GLSL）。名前は isl 接頭辞 */
export const ATMOSPHERE_GLSL = /* glsl */ `
#define ISL_PI 3.14159265
#define ISL_RG ${f(ATMO.RG)}
#define ISL_RT ${f(ATMO.RT)}
#define ISL_BETA_R ${v3(ATMO.BETA_R)}
#define ISL_H_R ${f(ATMO.H_R)}
#define ISL_BETA_MS ${f(ATMO.BETA_MS)}
#define ISL_BETA_MA ${f(ATMO.BETA_MA)}
#define ISL_H_M ${f(ATMO.H_M)}
#define ISL_MIE_SCALE ${f(ATMO.MIE_SCALE)}
#define ISL_BETA_O ${v3(ATMO.BETA_O)}
float islOzone(float h){ return max(0.0, 1.0 - abs(h - 25000.0) / 15000.0); }
vec3 islExtinction(float h){
  return ISL_BETA_R * exp(-h / ISL_H_R) + vec3((ISL_BETA_MS + ISL_BETA_MA) * ISL_MIE_SCALE * exp(-h / ISL_H_M)) + ISL_BETA_O * islOzone(h);
}
// 球との交点（ro からの距離 near, far）。交わらなければ (-1, -1)
vec2 islRaySphere(vec3 ro, vec3 rd, float r){
  float b = dot(ro, rd); float c = dot(ro, ro) - r * r; float d = b * b - c;
  if (d < 0.0) return vec2(-1.0);
  d = sqrt(d); return vec2(-b - d, -b + d);
}
float islPhaseRayleigh(float mu){ return 3.0 / (16.0 * ISL_PI) * (1.0 + mu * mu); }
// Cornette-Shanks（エアロゾル）
float islPhaseMie(float mu, float g){
  float g2 = g * g;
  return 3.0 / (8.0 * ISL_PI) * ((1.0 - g2) * (1.0 + mu * mu)) / ((2.0 + g2) * pow(1.0 + g2 - 2.0 * g * mu, 1.5));
}
float islPhaseHG(float mu, float g){
  float g2 = g * g;
  return (1.0 - g2) / (4.0 * ISL_PI * pow(max(1.0 + g2 - 2.0 * g * mu, 1e-4), 1.5));
}
`

const BAKE_VERT = /* glsl */ `
varying vec2 vUv;
void main(){ vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0.0, 1.0); }
`

const BAKE_FRAG = /* glsl */ `
${ATMOSPHERE_GLSL}
uniform vec3 uSunDirBake;
uniform float uESunBake;
varying vec2 vUv;
vec3 lutDir(vec2 uv){
  float az = (uv.x - 0.5) * 2.0 * ISL_PI;
  float v = uv.y * 2.0 - 1.0;
  float lat = sign(v) * v * v * 0.5 * ISL_PI;
  return vec3(sin(az) * cos(lat), sin(lat), cos(az) * cos(lat));
}
vec3 sunTransmittance(vec3 p){
  if (islRaySphere(p, uSunDirBake, ISL_RG).x > 0.0) return vec3(0.0);
  float t = islRaySphere(p, uSunDirBake, ISL_RT).y; float dt = t / 12.0; vec3 od = vec3(0.0);
  for (int i = 0; i < 12; i++){ vec3 q = p + uSunDirBake * (float(i) + 0.5) * dt; od += islExtinction(length(q) - ISL_RG) * dt; }
  return exp(-od);
}
void main(){
  // 水平より下の行は水平の空にする（地面で止まる暗い値を持たない。islSkyLut を少し下向きで引いても地平線の空になる）
  vec3 dir = lutDir(vUv);
  dir = normalize(vec3(dir.x, max(dir.y, 0.0), dir.z));
  vec3 ro = vec3(0.0, ISL_RG + ${f(ATMO.OBS_H)}, 0.0);
  float tEnd = islRaySphere(ro, dir, ISL_RT).y;
  float tg = islRaySphere(ro, dir, ISL_RG).x;
  if (tg > 0.0) tEnd = tg;
  float mu = dot(dir, uSunDirBake);
  float pR = islPhaseRayleigh(mu), pM = islPhaseMie(mu, ${f(ATMO.MIE_G)});
  vec3 L = vec3(0.0), T = vec3(1.0);
  float tPrev = 0.0;
  const vec3 MS_TINT = ${v3(ATMO.MS_TINT)};
  for (int i = 0; i < 64; i++){
    float s = (float(i) + 1.0) / 64.0;
    float t = tEnd * s * s;
    float dt = t - tPrev; float tm = tPrev + 0.5 * dt; tPrev = t;
    vec3 p = ro + dir * tm; float h = length(p) - ISL_RG;
    vec3 sR = ISL_BETA_R * exp(-h / ISL_H_R);
    vec3 sM = vec3(ISL_BETA_MS * exp(-h / ISL_H_M) * ISL_MIE_SCALE);
    vec3 ext = islExtinction(h);
    vec3 Ts = sunTransmittance(p);
    vec3 S = (sR * pR + sM * pM) * Ts + (sR + sM) * ${f(ATMO.MS)} * MS_TINT * Ts;
    vec3 Tst = exp(-ext * dt);
    L += T * S * (1.0 - Tst) / max(ext, vec3(1e-12));
    T *= Tst;
  }
  gl_FragColor = vec4(L * uESunBake, 1.0);
}
`

/** 全画面の三角形（位置 xy が −1..3） */
export function fullScreenTriangle(): BufferGeometry {
  const g = new BufferGeometry()
  g.setAttribute('position', new BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3))
  return g
}

export interface SkyLut {
  texture: Texture
  dispose(): void
}

function configureLutTexture(t: Texture): void {
  t.wrapS = RepeatWrapping
  t.wrapT = ClampToEdgeWrapping
  t.magFilter = LinearFilter
  t.minFilter = LinearFilter
  t.generateMipmaps = false
  t.colorSpace = NoColorSpace
}

/**
 * GPU で 1 回だけ焼く（半精度の描画先が要る）。描画先・XR・autoClear を保存して戻す。
 */
export function bakeSkyLutGpu(gl: WebGLRenderer, width: number, height: number, sunDir: Vector3): SkyLut {
  const rt = new WebGLRenderTarget(width, height, { type: HalfFloatType, format: RGBAFormat, depthBuffer: false, stencilBuffer: false })
  configureLutTexture(rt.texture)
  const geo = fullScreenTriangle()
  const mat = new ShaderMaterial({
    vertexShader: BAKE_VERT,
    fragmentShader: BAKE_FRAG,
    uniforms: { uSunDirBake: { value: sunDir.clone().normalize() }, uESunBake: { value: E_SUN_TOA } },
    depthTest: false,
    depthWrite: false,
    blending: NoBlending,
    toneMapped: false,
  })
  const mesh = new Mesh(geo, mat)
  mesh.frustumCulled = false
  const scene = new Scene()
  scene.add(mesh)
  const cam = new OrthographicCamera(-1, 1, 1, -1, 0, 1)
  const prevRT = gl.getRenderTarget()
  const prevFace = gl.getActiveCubeFace()
  const prevMip = gl.getActiveMipmapLevel()
  const prevXr = gl.xr.enabled
  const prevAuto = gl.autoClear
  const prevShadow = gl.shadowMap.autoUpdate
  try {
    gl.xr.enabled = false
    gl.autoClear = false
    gl.shadowMap.autoUpdate = false
    gl.setRenderTarget(rt)
    gl.render(scene, cam)
  } finally {
    gl.setRenderTarget(prevRT, prevFace, prevMip)
    gl.xr.enabled = prevXr
    gl.autoClear = prevAuto
    gl.shadowMap.autoUpdate = prevShadow
    geo.dispose()
    mat.dispose()
  }
  return { texture: rt.texture, dispose: () => rt.dispose() }
}

// ---------------------------------------------------------------------------
// CPU（半精度の描画先が無い端末と、太陽の色の計算）
// ---------------------------------------------------------------------------

function extinction(h: number, k: number): number {
  return (
    ATMO.BETA_R[k] * Math.exp(-h / ATMO.H_R) +
    (ATMO.BETA_MS + ATMO.BETA_MA) * ATMO.MIE_SCALE * Math.exp(-h / ATMO.H_M) +
    ATMO.BETA_O[k] * Math.max(0, 1 - Math.abs(h - 25000) / 15000)
  )
}

/** 高さ h0 の観測者から太陽の向き（仰角 elRad）への透過率（RGB） */
export function sunTransmittance(elRad: number, h0: number = ATMO.OBS_H): [number, number, number] {
  const r0 = ATMO.RG + h0
  const sy = Math.sin(elRad)
  const sx = Math.cos(elRad)
  const b = r0 * sy
  const c = r0 * r0 - ATMO.RT * ATMO.RT
  const t = -b + Math.sqrt(b * b - c)
  const n = 400
  const dt = t / n
  const od = [0, 0, 0]
  for (let i = 0; i < n; i++) {
    const s = (i + 0.5) * dt
    const h = Math.hypot(sx * s, r0 + sy * s) - ATMO.RG
    for (let k = 0; k < 3; k++) od[k] += extinction(h, k) * dt
  }
  return [Math.exp(-od[0]), Math.exp(-od[1]), Math.exp(-od[2])]
}

/**
 * CPU で LUT を焼く生成器（jobs で区切る）。out は RGBA の Float32 で、絶対の放射輝度。
 * 太陽の透過率は高さの表で引く（太陽は止まっているので高さだけで決まる）。
 */
export function* bakeSkyLutCpu(width: number, height: number, sunDir: Vector3, out: Float32Array): Generator<void, void, void> {
  const sun = [sunDir.x, sunDir.y, sunDir.z]
  const sl = Math.hypot(sun[0], sun[1], sun[2])
  for (let k = 0; k < 3; k++) sun[k] /= sl
  const TN = 256
  const ttab = new Float32Array(TN * 3)
  for (let i = 0; i < TN; i++) {
    const h0 = (i / (TN - 1)) * 100e3
    const r0 = ATMO.RG + h0
    const b = r0 * sun[1]
    const c = r0 * r0 - ATMO.RT * ATMO.RT
    const t = -b + Math.sqrt(Math.max(0, b * b - c))
    const n = 48
    const dt = t / n
    const od = [0, 0, 0]
    for (let j = 0; j < n; j++) {
      const s = (j + 0.5) * dt
      const h = Math.hypot(sun[0] * s, r0 + sun[1] * s, sun[2] * s) - ATMO.RG
      for (let k = 0; k < 3; k++) od[k] += extinction(h, k) * dt
    }
    for (let k = 0; k < 3; k++) ttab[i * 3 + k] = Math.exp(-od[k])
  }
  const tsun = (h: number, k: number) => {
    const fi = Math.min(TN - 1.001, Math.max(0, (h / 100e3) * (TN - 1)))
    const i = fi | 0
    const a = fi - i
    return ttab[i * 3 + k] * (1 - a) + ttab[(i + 1) * 3 + k] * a
  }
  const g = ATMO.MIE_G
  const g2 = g * g
  const steps = 40
  for (let y = 0; y < height; y++) {
    const v = ((y + 0.5) / height) * 2 - 1
    const lat = Math.max(0, Math.sign(v) * v * v * (Math.PI / 2))
    for (let x = 0; x < width; x++) {
      const az = ((x + 0.5) / width - 0.5) * 2 * Math.PI
      const d = [Math.sin(az) * Math.cos(lat), Math.sin(lat), Math.cos(az) * Math.cos(lat)]
      const r0 = ATMO.RG + ATMO.OBS_H
      const b = r0 * d[1]
      let tEnd = -b + Math.sqrt(b * b - (r0 * r0 - ATMO.RT * ATMO.RT))
      const disc = b * b - (r0 * r0 - ATMO.RG * ATMO.RG)
      if (disc > 0 && -b - Math.sqrt(disc) > 0) tEnd = -b - Math.sqrt(disc)
      const mu = d[0] * sun[0] + d[1] * sun[1] + d[2] * sun[2]
      const pR = (3 / (16 * Math.PI)) * (1 + mu * mu)
      const pM = ((3 / (8 * Math.PI)) * ((1 - g2) * (1 + mu * mu))) / ((2 + g2) * Math.pow(1 + g2 - 2 * g * mu, 1.5))
      const L = [0, 0, 0]
      const T = [1, 1, 1]
      let tPrev = 0
      for (let i = 0; i < steps; i++) {
        const s = (i + 1) / steps
        const t = tEnd * s * s
        const dt = t - tPrev
        const tm = tPrev + 0.5 * dt
        tPrev = t
        const h = Math.hypot(d[0] * tm, r0 + d[1] * tm, d[2] * tm) - ATMO.RG
        const sM = ATMO.BETA_MS * Math.exp(-h / ATMO.H_M) * ATMO.MIE_SCALE
        for (let k = 0; k < 3; k++) {
          const sR = ATMO.BETA_R[k] * Math.exp(-h / ATMO.H_R)
          const e = extinction(h, k)
          const S = (sR * pR + sM * pM + (sR + sM) * ATMO.MS * ATMO.MS_TINT[k]) * tsun(h, k)
          const a = Math.exp(-e * dt)
          L[k] += (T[k] * S * (1 - a)) / Math.max(e, 1e-12)
          T[k] *= a
        }
      }
      const o = (y * width + x) * 4
      out[o] = L[0] * E_SUN_TOA
      out[o + 1] = L[1] * E_SUN_TOA
      out[o + 2] = L[2] * E_SUN_TOA
      out[o + 3] = 1
    }
    if ((y & 3) === 3) yield
  }
}

/** CPU で焼いた LUT を半精度の DataTexture にする */
export function lutDataTexture(width: number, height: number, data: Float32Array): DataTexture {
  const half = new Uint16Array(data.length)
  for (let i = 0; i < data.length; i++) half[i] = DataUtils.toHalfFloat(data[i])
  const t = new DataTexture(half, width, height, RGBAFormat, HalfFloatType)
  configureLutTexture(t)
  t.flipY = false
  t.needsUpdate = true
  return t
}
