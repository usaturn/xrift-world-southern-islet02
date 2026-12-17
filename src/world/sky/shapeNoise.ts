/**
 * 雲の形の 3D ノイズ（Spec §5.B のパラメータ）。64³ の RGBA8 を GPU で層ごとに作る（CPU では 0.35〜0.56 s かかり、
 * スマートフォンで固まるため）。Schneider 2015 の並び: R = Perlin-Worley（もくもくした土台）、G・B・A = 周波数を上げた
 * Worley の fBm。どの軸も周期 1 で繋がる。ハッシュは整数（uint）で、fract(sin()) は使わない。
 */
import {
  LinearFilter,
  Mesh,
  NoBlending,
  NoColorSpace,
  OrthographicCamera,
  RepeatWrapping,
  RGBAFormat,
  Scene,
  ShaderMaterial,
  UnsignedByteType,
  WebGL3DRenderTarget,
  type Texture,
  type WebGLRenderer,
} from 'three'
import { fullScreenTriangle } from './atmosphere'

export const SHAPE_RES = 64

const VERT = /* glsl */ `
void main(){ gl_Position = vec4(position.xy, 0.0, 1.0); }
`

const FRAG = /* glsl */ `
uniform float uLayer;
uniform float uSeed;
uint h3(ivec3 c, uint seed){
  uint h = (uint(c.x) * 0x27d4eb2du) ^ (uint(c.y) * 0x165667b1u) ^ (uint(c.z) * 0x9e3779b1u) ^ (seed * 0x85ebca6bu);
  h = (h ^ (h >> 15u)) * 0x2c1b3c6du;
  h = (h ^ (h >> 12u)) * 0x297a2d39u;
  h ^= h >> 15u;
  return h;
}
// per は 2 の冪（負の % は GLSL ES 3.00 で未定義なので & で折り返す）
ivec3 wrap3(ivec3 c, int per){ return c & ivec3(per - 1); }
vec3 grad(uint h){
  uint k = h % 12u;
  if (k < 4u) return vec3(k == 0u || k == 2u ? 1.0 : -1.0, k < 2u ? 1.0 : -1.0, 0.0);
  if (k < 8u) return vec3(k == 4u || k == 6u ? 1.0 : -1.0, 0.0, k < 6u ? 1.0 : -1.0);
  return vec3(0.0, k == 8u || k == 10u ? 1.0 : -1.0, k < 10u ? 1.0 : -1.0);
}
vec3 fade3(vec3 t){ return t * t * t * (t * (t * 6.0 - 15.0) + 10.0); }
float perlin3(vec3 p, int per, uint seed){
  ivec3 i = ivec3(floor(p)); vec3 f = p - vec3(i); vec3 u = fade3(f);
  float n000 = dot(grad(h3(wrap3(i, per), seed)), f);
  float n100 = dot(grad(h3(wrap3(i + ivec3(1, 0, 0), per), seed)), f - vec3(1.0, 0.0, 0.0));
  float n010 = dot(grad(h3(wrap3(i + ivec3(0, 1, 0), per), seed)), f - vec3(0.0, 1.0, 0.0));
  float n110 = dot(grad(h3(wrap3(i + ivec3(1, 1, 0), per), seed)), f - vec3(1.0, 1.0, 0.0));
  float n001 = dot(grad(h3(wrap3(i + ivec3(0, 0, 1), per), seed)), f - vec3(0.0, 0.0, 1.0));
  float n101 = dot(grad(h3(wrap3(i + ivec3(1, 0, 1), per), seed)), f - vec3(1.0, 0.0, 1.0));
  float n011 = dot(grad(h3(wrap3(i + ivec3(0, 1, 1), per), seed)), f - vec3(0.0, 1.0, 1.0));
  float n111 = dot(grad(h3(wrap3(i + ivec3(1, 1, 1), per), seed)), f - vec3(1.0, 1.0, 1.0));
  return mix(mix(mix(n000, n100, u.x), mix(n010, n110, u.x), u.y), mix(mix(n001, n101, u.x), mix(n011, n111, u.x), u.y), u.z);
}
float worley3(vec3 p, int per, uint seed){
  ivec3 i = ivec3(floor(p));
  float best = 9.0;
  for (int dz = -1; dz <= 1; dz++)
  for (int dy = -1; dy <= 1; dy++)
  for (int dx = -1; dx <= 1; dx++){
    ivec3 c = i + ivec3(dx, dy, dz);
    uint h = h3(wrap3(c, per), seed);
    vec3 fp = vec3(c) + vec3(float(h & 1023u), float((h >> 10u) & 1023u), float((h >> 20u) & 1023u)) / 1024.0;
    vec3 d = fp - p;
    best = min(best, dot(d, d));
  }
  return max(0.0, 1.0 - sqrt(best));
}
float remap(float v, float a, float b, float c, float d){ return c + (v - a) / (b - a) * (d - c); }
#define PERLIN_GAIN 1.3
// Worley（反転した F1）はほとんどが 0.3〜1 に入るので、0..1 に広げる
float wstretch(float w){ return clamp((w - 0.3) / 0.65, 0.0, 1.0); }
void main(){
  vec3 fp = vec3(floor(gl_FragCoord.xy), uLayer) / ${SHAPE_RES.toFixed(1)};
  uint seed = uint(uSeed);
  float p = 0.0, amp = 1.0, norm = 0.0;
  for (int o = 0; o < 4; o++){
    int per = 4 << o;
    p += amp * perlin3(fp * float(per), per, seed + uint(o));
    norm += amp; amp *= 0.5;
  }
  // 値の幅を広げる（密度の閾値で雲が削れ、もくもくした塊と隙間ができる）
  p = clamp(p / norm * PERLIN_GAIN + 0.5, 0.0, 1.0);
  float w4 = wstretch(worley3(fp * 4.0, 4, seed + 11u));
  float w8 = wstretch(worley3(fp * 8.0, 8, seed + 12u));
  float w16 = wstretch(worley3(fp * 16.0, 16, seed + 13u));
  float w32 = wstretch(worley3(fp * 32.0, 32, seed + 14u));
  float wf1 = w4 * 0.625 + w8 * 0.25 + w16 * 0.125;
  float wf2 = w8 * 0.625 + w16 * 0.25 + w32 * 0.125;
  float wf3 = w16 * 0.75 + w32 * 0.25;
  float pw = clamp(remap(p, 0.0, 1.0, wf1, 1.0), 0.0, 1.0);
  gl_FragColor = vec4(pw, wf1, wf2, wf3);
}
`

/**
 * 層ごとに作る 3D ノイズ。step(gl, n) を毎フレーム呼び、n 層ずつ描く。done が真になったら texture を使える。
 */
export class ShapeNoise {
  readonly rt: WebGL3DRenderTarget
  private readonly mat: ShaderMaterial
  private readonly scene = new Scene()
  private readonly cam = new OrthographicCamera(-1, 1, 1, -1, 0, 1)
  private layer = 0

  constructor(seed: number) {
    const rt = new WebGL3DRenderTarget(SHAPE_RES, SHAPE_RES, SHAPE_RES, {
      format: RGBAFormat,
      type: UnsignedByteType,
      depthBuffer: false,
      stencilBuffer: false,
    })
    const t = rt.texture
    t.wrapS = RepeatWrapping
    t.wrapT = RepeatWrapping
    t.wrapR = RepeatWrapping
    t.magFilter = LinearFilter
    t.minFilter = LinearFilter
    t.generateMipmaps = false
    t.colorSpace = NoColorSpace
    this.rt = rt
    this.mat = new ShaderMaterial({
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: { uLayer: { value: 0 }, uSeed: { value: seed % 65536 } },
      depthTest: false,
      depthWrite: false,
      blending: NoBlending,
      toneMapped: false,
    })
    const mesh = new Mesh(fullScreenTriangle(), this.mat)
    mesh.frustumCulled = false
    this.scene.add(mesh)
  }

  get done(): boolean {
    return this.layer >= SHAPE_RES
  }

  get texture(): Texture {
    return this.rt.texture
  }

  /** n 層を描く（呼び出し側が描画先・XR・autoClear を保存して戻す） */
  step(gl: WebGLRenderer, n: number): void {
    for (let i = 0; i < n && this.layer < SHAPE_RES; i++, this.layer++) {
      this.mat.uniforms.uLayer.value = this.layer
      gl.setRenderTarget(this.rt, this.layer)
      gl.render(this.scene, this.cam)
    }
  }

  dispose(): void {
    this.rt.dispose()
    this.mat.dispose()
    for (const c of this.scene.children) (c as Mesh).geometry.dispose()
  }
}
