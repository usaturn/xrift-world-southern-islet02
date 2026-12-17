/**
 * scene・renderer の設定の保存と復元（Spec §4.2・§7）。各パッケージは gl・scene を直接書き換えない。
 * どちらもマウント時に前の値を保存し、アンマウント時に「まだ自分の値なら」戻す
 * （基盤は scene を 1 つだけ持ち、ポータルでの移動で Canvas が使い回される）。
 */
import { useThree } from '@react-three/fiber'
import { useLayoutEffect } from 'react'
import type { Texture, ToneMapping } from 'three'

export function useSceneOverrides(o: { environment?: Texture | null; environmentIntensity?: number }): void {
  const scene = useThree((s) => s.scene)
  const { environment, environmentIntensity } = o
  useLayoutEffect(() => {
    const setEnv = environment !== undefined
    const setInt = environmentIntensity !== undefined
    const prevEnv = scene.environment
    const prevInt = scene.environmentIntensity
    if (setEnv) scene.environment = environment
    if (setInt) scene.environmentIntensity = environmentIntensity
    return () => {
      if (setEnv && scene.environment === environment) scene.environment = prevEnv
      if (setInt && scene.environmentIntensity === environmentIntensity) scene.environmentIntensity = prevInt
    }
  }, [scene, environment, environmentIntensity])
}

export function useRendererOverrides(o: { toneMapping?: ToneMapping; exposure?: number }): void {
  const gl = useThree((s) => s.gl)
  const { toneMapping, exposure } = o
  useLayoutEffect(() => {
    const setTm = toneMapping !== undefined
    const setEx = exposure !== undefined
    const prevTm = gl.toneMapping
    const prevEx = gl.toneMappingExposure
    // 種類の変更は全 program の作り直しになるので、今の値と違うときだけ変える
    if (setTm && gl.toneMapping !== toneMapping) gl.toneMapping = toneMapping
    if (setEx) gl.toneMappingExposure = exposure
    return () => {
      if (setTm && gl.toneMapping === toneMapping && prevTm !== toneMapping) gl.toneMapping = prevTm
      if (setEx && gl.toneMappingExposure === exposure) gl.toneMappingExposure = prevEx
    }
  }, [gl, toneMapping, exposure])
}
