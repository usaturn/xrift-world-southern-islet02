/**
 * 雲のキューブ（Spec §5.B の 5）。B が持つ。
 *
 * - WebGLCubeRenderTarget（RGBA 半精度、ミップなし）に、事前乗算の雲の色（rgb）と被覆（a）を持つ。
 * - 1 フレームに数枚の 64² のタイルだけを描き直す。1 枚は 2 回の描画:
 *   (a) 64² の仮の描画先に、今の時刻のレイマーチと、風で移した履歴を mix(hist, new, α) で書く（キューブは読むだけ）。
 *   (b) 仮の描画先を、キューブの面のタイルの範囲（viewport・scissor）へ写す。
 * - 地平線より下（y < −0.03）だけのタイルは描かない（ドームは地平線より下に遠くの海を描くので、キューブを読まない）。
 * - 順: 面 +Y、+X、+Z、−X、−Z。面の中は蛇行（隣のタイルの時刻を近づける）。
 * - 最初の埋めは 1 フレームに 16 タイル、α = 1。時刻を止めたプレビューでは 1 タイルあたり 4 回のずらしの平均で埋め、
 *   以後は描き直さない。
 */
import {
  Color,
  HalfFloatType,
  LinearFilter,
  Mesh,
  NearestFilter,
  NoBlending,
  NoColorSpace,
  OrthographicCamera,
  RGBAFormat,
  Scene,
  ShaderMaterial,
  Vector2,
  WebGLCubeRenderTarget,
  WebGLRenderTarget,
  type IUniform,
  type Texture,
  type WebGLRenderer,
} from 'three'
import { AERIAL_CHUNK } from '../glsl/aerial.glsl'
import { glslDefines, UNIFORM_DECLS } from '../glsl/globals.glsl'
import type { QualityTier } from '../quality'
import { GLOBAL_UNIFORMS, SKY_UNIFORMS, WATER_UNIFORMS } from '../uniforms'
import { ATMOSPHERE_GLSL, fullScreenTriangle } from './atmosphere'
import { CLOUDS_GLSL } from './clouds.glsl'
import { WEATHER_GLSL } from './weather'

export const TILE = 64
/** 最初の埋めの 1 フレームのタイル数（時刻を止めたとき。動かすときは 1/FROZEN_PASSES） */
const FILL_PER_FRAME = 16
/** 履歴と混ぜる割合 */
const HISTORY_ALPHA = 0.2
/** 最初の埋めの 1 タイルのずらしの回数（1 回だと入った直後の雲が粒っぽい） */
const FROZEN_PASSES = 4
/** これより下だけのタイルは描かない */
const MIN_Y = -0.03

interface TierParams {
  size: number
  steps: number
  lightSteps: number
  lightStep0: number
  lightStepMul: number
  detail: boolean
}

export const CLOUD_TIER: Record<QualityTier, TierParams> = {
  high: { size: 512, steps: 48, lightSteps: 5, lightStep0: 45, lightStepMul: 2, detail: true },
  low: { size: 384, steps: 24, lightSteps: 2, lightStep0: 110, lightStepMul: 4, detail: false },
}

/** 共有の uniform の宣言（雲・ドームのシェーダーが使う分） */
export const SKY_SHADER_DECLS = ['uSkyLut', 'uESun', 'uWeather', 'uCloudOffset', 'uCloudCoverage', 'uSunDir', 'uSunColor', 'uSunIntensity', 'uDeepUpwell']
  .map((n) => UNIFORM_DECLS[n])
  .join('\n')

/** 共有の uniform の参照（同じ IUniform を渡す。値だけを書き換える） */
export function sharedSkyUniforms(): Record<string, IUniform> {
  return {
    uSkyLut: SKY_UNIFORMS.uSkyLut,
    uESun: SKY_UNIFORMS.uESun,
    uWeather: SKY_UNIFORMS.uWeather,
    uCloudOffset: SKY_UNIFORMS.uCloudOffset,
    uCloudCoverage: SKY_UNIFORMS.uCloudCoverage,
    uSunDir: GLOBAL_UNIFORMS.uSunDir,
    uSunColor: GLOBAL_UNIFORMS.uSunColor,
    uSunIntensity: GLOBAL_UNIFORMS.uSunIntensity,
    uDeepUpwell: WATER_UNIFORMS.uDeepUpwell,
  }
}

/** キューブの面の画素（st = 0..1）の向き（WebGL のキューブの規約。three のキューブの描画先はこの向きで読む） */
export const FACE_DIR_GLSL = /* glsl */ `
vec3 islFaceDir(int face, vec2 st){
  vec2 c = st * 2.0 - 1.0;
  vec3 d;
  if (face == 0) d = vec3(1.0, -c.y, -c.x);
  else if (face == 1) d = vec3(-1.0, -c.y, c.x);
  else if (face == 2) d = vec3(c.x, 1.0, c.y);
  else if (face == 3) d = vec3(c.x, -1.0, -c.y);
  else if (face == 4) d = vec3(c.x, -c.y, 1.0);
  else d = vec3(-c.x, -c.y, -1.0);
  return normalize(d);
}
`

const VERT = /* glsl */ `
void main(){ gl_Position = vec4(position.xy, 0.0, 1.0); }
`

function marchFrag(tier: QualityTier): string {
  const p = CLOUD_TIER[tier]
  return /* glsl */ `
${glslDefines(tier)}
#define CLOUD_STEPS ${p.steps}
#define LIGHT_STEPS ${p.lightSteps}
#define LIGHT_STEP0 ${p.lightStep0.toFixed(1)}
#define LIGHT_STEP_MUL ${p.lightStepMul.toFixed(1)}
#define CLOUD_DETAIL ${p.detail ? '1.0' : '0.0'}
${SKY_SHADER_DECLS}
uniform highp sampler3D uShape;
uniform samplerCube uHist;
uniform vec2 uCloudOffset3;
uniform float uCloudEvolve;
uniform int uFace;
uniform vec2 uOrigin;
uniform float uSize;
uniform float uAlpha;
uniform float uDt;
uniform float uUpdateIdx;
uniform int uPasses;
${ATMOSPHERE_GLSL}
${AERIAL_CHUNK.fragment}
${WEATHER_GLSL}
${CLOUDS_GLSL}
${FACE_DIR_GLSL}
// 雲の層の代表の高さの面で、dt 秒前にその塊があった向き
vec3 islCloudDirPrev(vec3 V, float dt){
  if (V.y < 0.02) return V;
  vec3 p = V * (CLOUD_REPROJ_H / V.y);
  p.xz -= CLOUD_WIND * dt;
  return normalize(p);
}
void main(){
  vec2 px = uOrigin + floor(gl_FragCoord.xy);
  vec3 V = islFaceDir(uFace, (px + 0.5) / uSize);
  vec3 sky = islSkyLut(V);
  float j0 = fract(0.7548776662 * px.x + 0.5698402910 * px.y + 0.6180339887 * uUpdateIdx);
  vec4 acc = vec4(0.0);
  for (int k = 0; k < ${FROZEN_PASSES}; k++){
    if (k >= uPasses) break;
    acc += islCloudPremult(V, sky, fract(j0 + float(k) / float(uPasses)));
  }
  vec4 nw = acc / float(uPasses);
  vec4 hist = uAlpha < 1.0 ? textureLod(uHist, islCloudDirPrev(V, uDt), 0.0) : nw;
  gl_FragColor = mix(hist, nw, uAlpha);
}
`
}

const COPY_FRAG = /* glsl */ `
uniform sampler2D uTemp;
uniform vec2 uOrigin;
void main(){ gl_FragColor = texelFetch(uTemp, ivec2(gl_FragCoord.xy - uOrigin), 0); }
`

interface Tile {
  face: number
  x: number
  y: number
}

/** 描くタイルの順（面 +Y、+X、+Z、−X、−Z。面の中は蛇行。地平線より下だけのタイルを除く） */
function tileOrder(size: number): Tile[] {
  const n = size / TILE
  const out: Tile[] = []
  for (const face of [2, 0, 4, 1, 5]) {
    let rows = n
    if (face !== 2) {
      // 側面の行 r は t ∈ [r/n, (r+1)/n]、向きの y = −(2t − 1)。上端が MIN_Y より上の行だけ
      rows = 0
      for (let r = 0; r < n; r++) if (-(2 * (r / n) - 1) > MIN_Y) rows = r + 1
    }
    for (let r = 0; r < rows; r++) {
      for (let i = 0; i < n; i++) out.push({ face, x: (r & 1) === 0 ? i : n - 1 - i, y: r })
    }
  }
  return out
}

export class CloudCube {
  readonly cube: WebGLCubeRenderTarget
  readonly size: number
  private readonly temp: WebGLRenderTarget
  private readonly march: ShaderMaterial
  private readonly copy: ShaderMaterial
  private readonly scene = new Scene()
  private readonly mesh: Mesh
  private readonly cam = new OrthographicCamera(-1, 1, 1, -1, 0, 1)
  private readonly tiles: Tile[]
  private readonly lastT: Float64Array
  private readonly count: Uint32Array
  private cursor = 0
  private cleared = false
  /** 最初の埋め（または埋め直し）が終わった */
  filled = false
  /** 時刻を止めたプレビューで埋め終えた（以後描かない） */
  private frozenDone = false

  constructor(tier: QualityTier, shape: Texture, readonly offset3: Vector2, readonly evolve: IUniform<number>) {
    const p = CLOUD_TIER[tier]
    this.size = p.size
    this.cube = new WebGLCubeRenderTarget(p.size, {
      type: HalfFloatType,
      format: RGBAFormat,
      generateMipmaps: false,
      minFilter: LinearFilter,
      magFilter: LinearFilter,
      depthBuffer: false,
      stencilBuffer: false,
    })
    this.cube.texture.colorSpace = NoColorSpace
    this.temp = new WebGLRenderTarget(TILE, TILE, {
      type: HalfFloatType,
      format: RGBAFormat,
      minFilter: NearestFilter,
      magFilter: NearestFilter,
      generateMipmaps: false,
      depthBuffer: false,
      stencilBuffer: false,
    })
    this.temp.texture.colorSpace = NoColorSpace
    this.march = new ShaderMaterial({
      name: 'isl.cloudTile',
      vertexShader: VERT,
      fragmentShader: marchFrag(tier),
      uniforms: {
        ...sharedSkyUniforms(),
        uShape: { value: shape },
        uHist: { value: this.cube.texture },
        uCloudOffset3: { value: offset3 },
        uCloudEvolve: evolve,
        uFace: { value: 0 },
        uOrigin: { value: new Vector2() },
        uSize: { value: p.size },
        uAlpha: { value: 1 },
        uDt: { value: 0 },
        uUpdateIdx: { value: 0 },
        uPasses: { value: 1 },
      },
      depthTest: false,
      depthWrite: false,
      blending: NoBlending,
      toneMapped: false,
    })
    this.copy = new ShaderMaterial({
      name: 'isl.cloudCopy',
      vertexShader: VERT,
      fragmentShader: COPY_FRAG,
      uniforms: { uTemp: { value: this.temp.texture }, uOrigin: { value: new Vector2() } },
      depthTest: false,
      depthWrite: false,
      blending: NoBlending,
      toneMapped: false,
    })
    this.mesh = new Mesh(fullScreenTriangle(), this.march)
    this.mesh.frustumCulled = false
    this.scene.add(this.mesh)
    this.tiles = tileOrder(p.size)
    this.lastT = new Float64Array(this.tiles.length)
    this.count = new Uint32Array(this.tiles.length)
  }

  get texture(): Texture {
    return this.cube.texture
  }

  /** 描くタイルの数（確かめ用） */
  get tileCount(): number {
    return this.tiles.length
  }

  /** 時刻を止めたプレビューで埋め終えた（以後は描かない） */
  get frozenComplete(): boolean {
    return this.frozenDone
  }

  /** 履歴を捨てて埋め直す（時刻が飛んだとき） */
  refill(): void {
    this.cursor = 0
    this.filled = false
    this.frozenDone = false
  }

  /**
   * 1 フレーム分のタイルを描く。呼び出し側が描画先などを保存して戻す（saveRenderer・restoreRenderer）。
   * 戻り値は、このフレームで最初の埋め（埋め直し）が終わったか。
   */
  update(gl: WebGLRenderer, tAbs: number, tilesPerFrame: number, frozen: boolean): boolean {
    if (frozen && this.frozenDone) return false
    if (!this.cleared) {
      for (let f = 0; f < 6; f++) {
        gl.setRenderTarget(this.cube, f)
        gl.clear(true, false, false)
      }
      this.cleared = true
    }
    const fill = !this.filled
    const n = fill ? (frozen ? FILL_PER_FRAME : FILL_PER_FRAME / FROZEN_PASSES) : tilesPerFrame
    const mu = this.march.uniforms
    let finished = false
    for (let i = 0; i < n; i++) {
      const idx = this.cursor
      const tile = this.tiles[idx]
      const ox = tile.x * TILE
      const oy = tile.y * TILE
      // (a) 仮の描画先へ
      mu.uFace.value = tile.face
      ;(mu.uOrigin.value as Vector2).set(ox, oy)
      mu.uAlpha.value = fill ? 1 : HISTORY_ALPHA
      mu.uPasses.value = fill ? FROZEN_PASSES : 1
      mu.uDt.value = fill ? 0 : Math.min(30, Math.max(0, tAbs - this.lastT[idx]))
      mu.uUpdateIdx.value = this.count[idx] % 1024
      this.mesh.material = this.march
      gl.setRenderTarget(this.temp)
      gl.render(this.scene, this.cam)
      // (b) キューブの面のタイルへ
      ;(this.copy.uniforms.uOrigin.value as Vector2).set(ox, oy)
      this.mesh.material = this.copy
      this.cube.viewport.set(ox, oy, TILE, TILE)
      this.cube.scissor.set(ox, oy, TILE, TILE)
      this.cube.scissorTest = true
      gl.setRenderTarget(this.cube, tile.face)
      gl.render(this.scene, this.cam)
      this.lastT[idx] = tAbs
      this.count[idx]++
      this.cursor++
      if (this.cursor >= this.tiles.length) {
        this.cursor = 0
        if (fill) {
          this.filled = true
          finished = true
          if (frozen) this.frozenDone = true
          break
        }
      }
    }
    this.cube.viewport.set(0, 0, this.size, this.size)
    this.cube.scissor.set(0, 0, this.size, this.size)
    this.cube.scissorTest = false
    this.mesh.material = this.march
    return finished
  }

  dispose(): void {
    this.cube.dispose()
    this.temp.dispose()
    this.march.dispose()
    this.copy.dispose()
    this.mesh.geometry.dispose()
  }
}

/** 描画の状態の保存と復元（タイル・LUT・ノイズ・環境の描画の前後） */
export interface RendererState {
  target: ReturnType<WebGLRenderer['getRenderTarget']>
  face: number
  mip: number
  xr: boolean
  autoClear: boolean
  shadowAuto: boolean
  clearAlpha: number
  clearColor: Color
}

export function saveRenderer(gl: WebGLRenderer): RendererState {
  return {
    target: gl.getRenderTarget(),
    face: gl.getActiveCubeFace(),
    mip: gl.getActiveMipmapLevel(),
    xr: gl.xr.enabled,
    autoClear: gl.autoClear,
    shadowAuto: gl.shadowMap.autoUpdate,
    clearAlpha: gl.getClearAlpha(),
    clearColor: gl.getClearColor(new Color()),
  }
}

/** 画面外の描画の設定（XR を外し、自動の clear と影の更新を止め、clear の色を透明の黒にする） */
export function prepareOffscreen(gl: WebGLRenderer): void {
  gl.xr.enabled = false
  gl.autoClear = false
  gl.shadowMap.autoUpdate = false
  gl.setClearColor(BLACK, 0)
}

export function restoreRenderer(gl: WebGLRenderer, s: RendererState): void {
  gl.setRenderTarget(s.target, s.face, s.mip)
  gl.xr.enabled = s.xr
  gl.autoClear = s.autoClear
  gl.shadowMap.autoUpdate = s.shadowAuto
  gl.setClearColor(s.clearColor, s.clearAlpha)
}

const BLACK = new Color(0, 0, 0)
