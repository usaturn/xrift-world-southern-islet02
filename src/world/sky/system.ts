/**
 * 空の全体の進行（Spec §5.B）。Sky コンポーネントが 1 つ作り、毎フレーム frame を呼ぶ。
 *
 * 起動の順: 天気（jobs）→ 空の LUT（GPU で 1 回。半精度の描画先が無ければ CPU の jobs）→ 形の 3D ノイズ（GPU、層ごと）
 * → 雲のキューブの最初の埋め（envState.cloudsFilled）→ 環境マップ（envState.ready）。
 * 画面外の描画はすべて 1 フレームに 1 回、描画先・XR・autoClear・影の自動更新・clear の色を保存して戻す範囲で行う。
 */
import {
  DataTexture,
  Vector2,
  Vector4,
  type IUniform,
  type Mesh,
  type ShaderMaterial,
  type Texture,
  type WebGLRenderer,
} from 'three'
import { scrollOf } from '../clock'
import { CLOUD_WIND, SEED } from '../constants'
import { enqueue } from '../jobs'
import type { QualityTier } from '../quality'
import { DEFAULT_SKY_LUT, DEFAULT_WEATHER, envState, GLOBAL_UNIFORMS, notifyEnv, SKY_UNIFORMS } from '../uniforms'
import { bakeSkyLutCpu, bakeSkyLutGpu, lutDataTexture, type SkyLut } from './atmosphere'
import { CloudCube, prepareOffscreen, restoreRenderer, saveRenderer } from './cloudCube'
import { createDome, createDomeMaterial } from './dome'
import { buildEnvMaps, type EnvMaps } from './env'
import { ShapeNoise } from './shapeNoise'
import { cloudAdvection, CLOUD_COVERAGE_VALUE, createWeatherTexture, weatherGenerator } from './weather'

/** LUT の大きさ */
const LUT_SIZE: Record<QualityTier, [number, number]> = { high: [256, 128], low: [128, 64] }
/** 1 フレームに描く形のノイズの層 */
const SHAPE_LAYERS_PER_FRAME = 16
/** 時刻がこれ以上飛んだら雲のキューブを埋め直す（s） */
const JUMP_S = 5
/** 雲の縁のゆらぎの目（m） */
const RUFFLE_M = 70
const RUFFLE_COARSE_M = 280

export class SkySystem {
  readonly dome: Mesh
  private readonly domeMat: ShaderMaterial
  private readonly cloudsTex: IUniform<Texture | null> = { value: null }
  private readonly cloudsOn: IUniform<number> = { value: 0 }
  private readonly ruffle: IUniform<Vector4> = { value: new Vector4() }
  private readonly offset3 = new Vector2()
  private readonly evolve: IUniform<number> = { value: 0 }
  private lut: SkyLut | null = null
  private weatherTex: DataTexture | null = null
  private shape: ShapeNoise | null = null
  private cube: CloudCube | null = null
  private env: EnvMaps | null = null
  private disposed = false
  private lastAbs = Number.NaN
  private finished = false
  /** 陸用の環境マップができたとき（代替の経路では null）に呼ぶ */
  onEnv: ((tex: Texture | null) => void) | null = null

  constructor(
    private readonly tier: QualityTier,
    readonly fallback: boolean,
  ) {
    this.domeMat = createDomeMaterial({
      mode: 'view',
      tier,
      fallback,
      clouds: this.cloudsTex,
      cloudsOn: this.cloudsOn,
      ruffle: this.ruffle,
    })
    this.dome = createDome(this.domeMat, -0.5)
    SKY_UNIFORMS.uCloudCoverage.value = CLOUD_COVERAGE_VALUE
    enqueue('sky/weather', weatherGenerator()).then(
      () => {
        if (this.disposed) return
        this.weatherTex = createWeatherTexture()
        SKY_UNIFORMS.uWeather.value = this.weatherTex
      },
      () => {
        /* jobs が console.error を出す */
      },
    )
    if (fallback) {
      const [w, h] = LUT_SIZE.low
      const data = new Float32Array(w * h * 4)
      enqueue('sky/lutCpu', bakeSkyLutCpu(w, h, GLOBAL_UNIFORMS.uSunDir.value, data)).then(
        () => {
          if (this.disposed) return
          const t = lutDataTexture(w, h, data)
          this.lut = { texture: t, dispose: () => t.dispose() }
          SKY_UNIFORMS.uSkyLut.value = t
        },
        () => {},
      )
    } else {
      this.shape = new ShapeNoise(SEED)
    }
  }

  /** 時刻が飛んだ（useServerClock().timeJumpCount が変わった） */
  timeJump(): void {
    this.cube?.refill()
  }

  /** 毎フレーム 1 回（useSafeFrame の中） */
  frame(gl: WebGLRenderer, tAbs: number, frozen: boolean, xr: boolean): void {
    // 移流（CPU で倍精度）
    this.evolve.value = cloudAdvection(tAbs, SKY_UNIFORMS.uCloudOffset.value, this.offset3)
    this.ruffle.value.set(
      -scrollOf(CLOUD_WIND[0] / RUFFLE_M, 256, tAbs),
      -scrollOf(CLOUD_WIND[1] / RUFFLE_M, 256, tAbs),
      -scrollOf(CLOUD_WIND[0] / RUFFLE_COARSE_M, 256, tAbs),
      -scrollOf(CLOUD_WIND[1] / RUFFLE_COARSE_M, 256, tAbs),
    )
    if (!frozen && Number.isFinite(this.lastAbs) && Math.abs(tAbs - this.lastAbs) > JUMP_S) this.cube?.refill()
    this.lastAbs = tAbs

    if (this.fallback) {
      if (!this.finished && this.lut && this.weatherTex) {
        this.finished = true
        envState.cloudsFilled = true
        envState.ready = true
        notifyEnv()
        this.onEnv?.(null)
      }
      return
    }

    const needLut = !this.lut
    const needShape = this.shape !== null && !this.shape.done
    const canCube = this.lut !== null && this.weatherTex !== null && this.shape !== null && this.shape.done
    if (!needLut && !needShape && !canCube) return
    if (frozen && this.cube?.frozenComplete) return

    const saved = saveRenderer(gl)
    try {
      prepareOffscreen(gl)
      if (needLut) {
        const [w, h] = LUT_SIZE[this.tier]
        this.lut = bakeSkyLutGpu(gl, w, h, GLOBAL_UNIFORMS.uSunDir.value)
        SKY_UNIFORMS.uSkyLut.value = this.lut.texture
      }
      if (needShape && this.shape) this.shape.step(gl, SHAPE_LAYERS_PER_FRAME)
      if (canCube && this.shape) {
        if (!this.cube) {
          this.cube = new CloudCube(this.tier, this.shape.texture, this.offset3, this.evolve)
          this.cloudsTex.value = this.cube.texture
        }
        const perFrame = xr || this.tier === 'low' ? 1 : 4
        const doneNow = this.cube.update(gl, tAbs, perFrame, frozen)
        if (doneNow && !this.finished) {
          this.finished = true
          this.cloudsOn.value = 1
          envState.cloudsFilled = true
          this.env = buildEnvMaps(gl, this.tier, this.cloudsTex, this.cloudsOn, this.ruffle)
          envState.oceanEnv = this.env.ocean.texture
          envState.ready = true
          this.onEnv?.(this.env.land.texture)
          notifyEnv()
        }
      }
    } finally {
      restoreRenderer(gl, saved)
    }
  }

  dispose(): void {
    this.disposed = true
    this.domeMat.dispose()
    this.dome.geometry.dispose()
    this.cube?.dispose()
    this.shape?.dispose()
    this.lut?.dispose()
    this.weatherTex?.dispose()
    this.env?.land.dispose()
    this.env?.ocean.dispose()
    if (SKY_UNIFORMS.uSkyLut.value === this.lut?.texture) SKY_UNIFORMS.uSkyLut.value = DEFAULT_SKY_LUT
    if (SKY_UNIFORMS.uWeather.value === this.weatherTex) SKY_UNIFORMS.uWeather.value = DEFAULT_WEATHER
    SKY_UNIFORMS.uCloudOffset.value.set(0, 0)
    SKY_UNIFORMS.uCloudCoverage.value = CLOUD_COVERAGE_VALUE
    envState.ready = false
    envState.cloudsFilled = false
    envState.oceanEnv = null
    notifyEnv()
  }
}
