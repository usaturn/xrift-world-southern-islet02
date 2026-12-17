/**
 * 遠くの影の焼き込み（Spec §5.A）。
 *
 * レイヤー 20（LAYER_FAR_SHADOW）の代理のメッシュ（E・G・H が置く静止した形。本描画と影のカメラはレイヤー 0 だけを
 * 描くので見えない）を、太陽の向きの正射影で 1024² の R8（±128 m、0.25 m/texel）へ白で描き（黒で消してから
 * scene.overrideMaterial に MeshBasic の白）、σ 2 texel のぼかしで半影を付けて反転する（1 = 日向。
 * uniforms.ts の DEFAULT_FAR_SHADOW と同じ向き）。結果を uFarShadow、変換を uFarShadowMatrix に入れる。
 *
 * - 呼ぶのは Lighting（jobs が空のときだけ、代理のメッシュの集まりが変わったら 1 回）。焼き込みは約 20 ms。
 * - renderer の状態（描画先・消す色・autoClear・XR・影の更新）と scene.background・overrideMaterial は保存して戻す。
 */
import {
  Color,
  type Camera,
  DoubleSide,
  LinearFilter,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  NoColorSpace,
  OrthographicCamera,
  PlaneGeometry,
  RedFormat,
  type Scene,
  Scene as ThreeScene,
  ShaderMaterial,
  UnsignedByteType,
  type WebGLRenderer,
  WebGLRenderTarget,
} from 'three'
import { LAYER_FAR_SHADOW } from '../../world/constants'
import { DEFAULT_FAR_SHADOW, GLOBAL_UNIFORMS } from '../../world/uniforms'

const RES = 1024
const HALF = 128
const SIGMA = 2

const BLUR_VERT = /* glsl */ `
varying vec2 vUv;
void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }
`

function blurFrag(invert: boolean): string {
  // σ 2 texel、半径 6 texel の 13 タップ
  const w: number[] = []
  let sum = 0
  for (let k = -6; k <= 6; k++) {
    const v = Math.exp(-(k * k) / (2 * SIGMA * SIGMA))
    w.push(v)
    sum += v
  }
  const taps = w
    .map((v, i) => `s += ${(v / sum).toFixed(6)} * texture2D(tSrc, vUv + uStep * ${(i - 6).toFixed(1)}).r;`)
    .join('\n  ')
  return /* glsl */ `
uniform sampler2D tSrc;
uniform vec2 uStep;
varying vec2 vUv;
void main(){
  float s = 0.0;
  ${taps}
  gl_FragColor = vec4(${invert ? '1.0 - s' : 's'}, 0.0, 0.0, 1.0);
}
`
}

function makeTarget(): WebGLRenderTarget {
  const t = new WebGLRenderTarget(RES, RES, {
    format: RedFormat,
    type: UnsignedByteType,
    minFilter: LinearFilter,
    magFilter: LinearFilter,
    generateMipmaps: false,
    depthBuffer: false,
    stencilBuffer: false,
  })
  t.texture.colorSpace = NoColorSpace
  return t
}

export interface FarShadowStats {
  bakes: number
  proxies: number
  lastMs: number
}

export class FarShadowBaker {
  private raw = makeTarget()
  private tmp = makeTarget()
  private out = makeTarget()
  private camera = new OrthographicCamera(-HALF, HALF, HALF, -HALF, 1, 2000)
  private white = new MeshBasicMaterial({ color: 0xffffff, side: DoubleSide })
  private quadScene = new ThreeScene()
  private quadCam = new OrthographicCamera(-1, 1, 1, -1, 0, 1)
  private blurH = new ShaderMaterial({
    vertexShader: BLUR_VERT,
    fragmentShader: blurFrag(false),
    uniforms: { tSrc: { value: null }, uStep: { value: [1 / RES, 0] } },
    depthTest: false,
    depthWrite: false,
  })
  private blurV = new ShaderMaterial({
    vertexShader: BLUR_VERT,
    fragmentShader: blurFrag(true),
    uniforms: { tSrc: { value: null }, uStep: { value: [0, 1 / RES] } },
    depthTest: false,
    depthWrite: false,
  })
  private quad: Mesh
  private bias = new Matrix4().set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1)
  private savedColor = new Color()
  readonly stats: FarShadowStats = { bakes: 0, proxies: 0, lastMs: 0 }

  constructor() {
    this.camera.layers.set(LAYER_FAR_SHADOW)
    this.quad = new Mesh(new PlaneGeometry(2, 2), this.blurH)
    this.quad.frustumCulled = false
    this.quadScene.add(this.quad)
  }

  /** 代理のメッシュの集まりの指紋（数・位置の和・太陽の向き）。変わったら焼き直す */
  signature(scene: Scene): { key: string; count: number } {
    let count = 0
    let acc = 0
    const mask = 1 << LAYER_FAR_SHADOW
    scene.traverseVisible((o) => {
      if (!(o.layers.mask & mask)) return
      const m = o as Mesh & { isMesh?: boolean; isInstancedMesh?: boolean; count?: number }
      if (!m.isMesh) return
      count++
      const e = o.matrixWorld.elements
      acc += e[12] * 1.37 + e[14] * 0.73 + e[13] * 0.11
      if (m.isInstancedMesh) acc += (m.count ?? 0) * 3.1
    })
    const s = GLOBAL_UNIFORMS.uSunDir.value
    return { key: `${count}|${acc.toFixed(3)}|${s.x.toFixed(4)},${s.y.toFixed(4)},${s.z.toFixed(4)}`, count }
  }

  /** 焼く。代理のメッシュが無ければ既定（全部日向）へ戻す */
  bake(gl: WebGLRenderer, scene: Scene, proxies: number): void {
    const t0 = performance.now()
    this.stats.proxies = proxies
    if (proxies === 0) {
      GLOBAL_UNIFORMS.uFarShadow.value = DEFAULT_FAR_SHADOW
      GLOBAL_UNIFORMS.uFarShadowMatrix.value.identity()
      return
    }
    const sun = GLOBAL_UNIFORMS.uSunDir.value
    const cam = this.camera
    cam.position.set(sun.x, sun.y, sun.z).multiplyScalar(800)
    cam.up.set(0, 1, 0)
    cam.lookAt(0, 0, 0)
    cam.updateMatrixWorld()
    cam.matrixWorldInverse.copy(cam.matrixWorld).invert()
    cam.updateProjectionMatrix()

    // 状態の保存
    const prevTarget = gl.getRenderTarget()
    gl.getClearColor(this.savedColor)
    const prevAlpha = gl.getClearAlpha()
    const prevAutoClear = gl.autoClear
    const prevXr = gl.xr.enabled
    const prevShadowAuto = gl.shadowMap.autoUpdate
    const prevShadowNeeds = gl.shadowMap.needsUpdate
    const prevBg = scene.background
    const prevOverride = scene.overrideMaterial
    try {
      gl.xr.enabled = false
      gl.shadowMap.autoUpdate = false
      gl.shadowMap.needsUpdate = false
      gl.autoClear = false
      scene.background = null
      scene.overrideMaterial = this.white
      gl.setClearColor(0x000000, 1)
      gl.setRenderTarget(this.raw)
      gl.clear(true, false, false)
      gl.render(scene, cam as Camera)
      scene.overrideMaterial = prevOverride
      scene.background = prevBg
      // ぼかし（横 → 縦で反転）
      this.quad.material = this.blurH
      this.blurH.uniforms.tSrc.value = this.raw.texture
      gl.setRenderTarget(this.tmp)
      gl.clear(true, false, false)
      gl.render(this.quadScene, this.quadCam)
      this.quad.material = this.blurV
      this.blurV.uniforms.tSrc.value = this.tmp.texture
      gl.setRenderTarget(this.out)
      gl.clear(true, false, false)
      gl.render(this.quadScene, this.quadCam)
    } finally {
      scene.overrideMaterial = prevOverride
      scene.background = prevBg
      gl.setRenderTarget(prevTarget)
      gl.setClearColor(this.savedColor, prevAlpha)
      gl.autoClear = prevAutoClear
      gl.xr.enabled = prevXr
      gl.shadowMap.autoUpdate = prevShadowAuto
      gl.shadowMap.needsUpdate = prevShadowNeeds
    }
    GLOBAL_UNIFORMS.uFarShadowMatrix.value.copy(this.bias).multiply(cam.projectionMatrix).multiply(cam.matrixWorldInverse)
    GLOBAL_UNIFORMS.uFarShadow.value = this.out.texture
    this.stats.bakes++
    this.stats.lastMs = Math.round((performance.now() - t0) * 10) / 10
  }

  dispose(): void {
    if (GLOBAL_UNIFORMS.uFarShadow.value === this.out.texture) {
      GLOBAL_UNIFORMS.uFarShadow.value = DEFAULT_FAR_SHADOW
      GLOBAL_UNIFORMS.uFarShadowMatrix.value.identity()
    }
    this.raw.dispose()
    this.tmp.dispose()
    this.out.dispose()
    this.white.dispose()
    this.blurH.dispose()
    this.blurV.dispose()
    this.quad.geometry.dispose()
  }
}
