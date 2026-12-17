/**
 * 環境マップ（Spec §5.B の 6）。雲のキューブが埋まったときに 1 回だけ作り、作り直さない。
 *
 * - 陸用: 太陽円盤を除いたドーム（空の LUT + 雲）で、下半球は砂の照り返し。high 256、low 128。
 * - 海用: 同じ空で、下半球は深い海の色。128。envState.oceanEnv に置く。
 * - PMREMGenerator.fromScene は描画先・XR・トーンマッピング（撮影中は無し）・autoClear を保存して戻す。
 */
import { PMREMGenerator, Scene, type IUniform, type Texture, type Vector4, type WebGLRenderer, type WebGLRenderTarget } from 'three'
import type { QualityTier } from '../quality'
import { createDome, createDomeMaterial, type DomeMode } from './dome'

export interface EnvMaps {
  land: WebGLRenderTarget
  ocean: WebGLRenderTarget
}

export function buildEnvMaps(
  gl: WebGLRenderer,
  tier: QualityTier,
  clouds: IUniform<Texture | null>,
  cloudsOn: IUniform<number>,
  ruffle: IUniform<Vector4>,
): EnvMaps {
  const pm = new PMREMGenerator(gl)
  const make = (mode: DomeMode, size: number): WebGLRenderTarget => {
    const mat = createDomeMaterial({ mode, tier, fallback: false, clouds, cloudsOn, ruffle })
    const mesh = createDome(mat, 0)
    const scene = new Scene()
    scene.add(mesh)
    try {
      return pm.fromScene(scene, 0, 0.1, 1000, { size })
    } finally {
      mat.dispose()
      mesh.geometry.dispose()
    }
  }
  try {
    const land = make('envLand', tier === 'high' ? 256 : 128)
    const ocean = make('envOcean', 128)
    return { land, ocean }
  } finally {
    pm.dispose()
  }
}
