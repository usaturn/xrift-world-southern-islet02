/**
 * 空・雲・環境（Spec §5.B）。B が持つ。
 *
 * - 空のドーム（大気散乱の LUT、体積雲のキューブ、太陽円盤、遠くの海と島影）を描き、雲を風で流す。
 * - 雲のキューブが埋まったら環境マップ（陸用・海用の PMREM）を 1 回だけ作り、scene.environment に置く。
 * - 半精度の描画先が無い端末（または ?probe=skyfallback）は、CPU で焼いた LUT と 2.5D の雲の層にし、環境マップを置かない
 *   （Lighting の HemisphereLight が残る）。
 * - ?probe=1: カメラの前に灰色の球を置き、空の光（上）と砂の照り返し（下）の受け方を見る。
 */
import { useThree } from '@react-three/fiber'
import { useServerClock } from '@xrift/world-components'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Mesh, MeshStandardMaterial, SphereGeometry, Vector3, type Texture } from 'three'
import { worldTime } from '../../world/clock'
import { debugHooks } from '../../world/debug'
import { useQuality } from '../../world/quality'
import { useSafeFrame } from '../../world/safeFrame'
import { useSceneOverrides } from '../../world/sceneOverrides'
import { SkySystem } from '../../world/sky/system'

const probeDir = new Vector3()

export function Sky() {
  const gl = useThree((s) => s.gl)
  const { tier, xr, caps } = useQuality()
  const { timeJumpCount } = useServerClock()
  const fallback = !caps.halfFloatRT || debugHooks.probe === 'skyfallback'
  const [env, setEnv] = useState<Texture | undefined>(undefined)
  // 作成と破棄を同じ effect で対にする（StrictMode の付け直しでも、破棄した物を使い回さない）
  const [sys, setSys] = useState<SkySystem | null>(null)
  useLayoutEffect(() => {
    const s = new SkySystem(tier, fallback)
    s.onEnv = (t) => setEnv(t ?? undefined)
    setSys(s)
    return () => {
      s.onEnv = null
      s.dispose()
      setSys(null)
      setEnv(undefined)
    }
  }, [tier, fallback])

  useSceneOverrides({ environment: env, environmentIntensity: env ? 1 : undefined })

  const seenJump = useRef(timeJumpCount)
  useEffect(() => {
    if (seenJump.current !== timeJumpCount) {
      seenJump.current = timeJumpCount
      sys?.timeJump()
    }
  }, [timeJumpCount, sys])

  const probe = useMemo(() => {
    if (debugHooks.probe !== '1') return null
    const m = new Mesh(
      new SphereGeometry(0.45, 64, 32),
      new MeshStandardMaterial({ color: 0x808080, roughness: 0.9, metalness: 0 }),
    )
    m.name = 'isl.skyProbe'
    return m
  }, [])
  useEffect(
    () => () => {
      if (!probe) return
      probe.geometry.dispose()
      ;(probe.material as MeshStandardMaterial).dispose()
    },
    [probe],
  )

  useSafeFrame(
    'Sky',
    (state) => {
      sys?.frame(gl, worldTime.abs, debugHooks.frozen, xr)
      if (probe) {
        const cam = state.camera
        cam.getWorldDirection(probeDir)
        probe.position.copy(cam.position).addScaledVector(probeDir, 3)
      }
    },
    -5,
  )

  return (
    <>
      {sys ? <primitive object={sys.dome} /> : null}
      {probe ? <primitive object={probe} /> : null}
    </>
  )
}

export default Sky
