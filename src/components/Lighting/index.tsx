/**
 * 光と影の箱（Spec §5.A）。
 *
 * - DirectionalLight: SUN_INTENSITY、SUN_COLOR、castShadow。向きは GLOBAL_UNIFORMS.uSunDir（プレビューの ?sun= も反映）。
 * - 影の箱: 毎フレーム、getViewer のカメラの世界座標 + 水平な前方 × 0.5·halfSize を、その点の地面の高さ（海の上では
 *   水面 0 m。深い海底へ下ろすと、水面での箱の位置が太陽の方位へ最大 約 27 m ずれる）へ下ろした点を中心にし、
 *   光の空間の texel の格子に合わせる。カメラが地面から 12 m 以上高いときは halfSize を
 *   clamp(0.45·視線が地面に当たるまでの距離, 30, 90) m に広げる。中心と halfSize は uShadowBox に書く。
 * - high: mapSize 2048・±30 m、low と VR 中: 1024・±20 m。radius 2.5（VR 中 1.0）、bias −0.0003、normalBias 0.04。
 *   low と VR 中は autoUpdate = false にして 1 フレームおきに needsUpdate。
 * - 遠くの影: jobs が空のとき、15 フレームおきにレイヤー 20 の代理のメッシュの集まりを調べ、変わっていたら焼き直す（farShadow.ts）。
 * - HemisphereLight（空 #668ac4、地面 #d9c7ae、強さ 1）: 陸用の環境マップが無い間だけ 1、あれば 0。
 * - useRendererOverrides({ toneMapping: NeutralToneMapping, exposure: EXPOSURE })。
 */
import { useThree } from '@react-three/fiber'
import { useLayoutEffect, useMemo, useRef } from 'react'
import { Color, DirectionalLight, HemisphereLight, Object3D, Vector3 } from 'three'
import { EXPOSURE, SUN_COLOR, SUN_INTENSITY, TONE_MAPPING } from '../../world/constants'
import { getIslandField, height } from '../../world/islandField'
import { jobs } from '../../world/jobs'
import { useQuality } from '../../world/quality'
import { useSafeFrame } from '../../world/safeFrame'
import { useRendererOverrides } from '../../world/sceneOverrides'
import { envState, GLOBAL_UNIFORMS } from '../../world/uniforms'
import { getViewer } from '../../world/viewer'
import { FarShadowBaker } from './farShadow'

const UP = new Vector3(0, 1, 0)

/** プレビューの stats と検査が読む（Lighting がマウントされている間だけ値がある） */
export const lightingDebug: {
  shadowBox: { center: [number, number, number]; half: number; mapSize: number } | null
  farShadow: { bakes: number; proxies: number; lastMs: number } | null
  /** 代理のメッシュの集まりを調べた回数（プレビューが、全部の Slot の準備の後に 1 回調べたことを待つのに使う） */
  farChecks: number
} = { shadowBox: null, farShadow: null, farChecks: 0 }

function groundAt(x: number, z: number): number {
  const f = getIslandField()
  return f ? f.heightAt(x, z) : height(x, z)
}

export function Lighting() {
  const { tier, xr } = useQuality()
  const scene = useThree((s) => s.scene)
  const gl = useThree((s) => s.gl)
  const light = useMemo(() => {
    const l = new DirectionalLight(new Color(SUN_COLOR), SUN_INTENSITY)
    l.name = 'sun'
    l.castShadow = true
    l.shadow.bias = -0.0003
    l.shadow.normalBias = 0.04
    l.shadow.camera.near = 1
    l.shadow.camera.far = 400
    return l
  }, [])
  const target = useMemo(() => {
    const t = new Object3D()
    t.name = 'sunTarget'
    return t
  }, [])
  const hemi = useMemo(() => {
    const h = new HemisphereLight(new Color('#668ac4'), new Color('#d9c7ae'), 1)
    h.name = 'hemiFallback'
    return h
  }, [])
  const baker = useMemo(() => new FarShadowBaker(), [])
  const tmp = useMemo(
    () => ({ pos: new Vector3(), fwd: new Vector3(), dir3: new Vector3(), right: new Vector3(), upL: new Vector3(), fwdL: new Vector3(), c: new Vector3() }),
    [],
  )
  const frame = useRef(0)
  const far = useRef({ key: '', next: 0 })

  useRendererOverrides({ toneMapping: TONE_MAPPING, exposure: EXPOSURE })

  const low = tier === 'low' || xr
  const mapSize = low ? 1024 : 2048
  const baseHalf = low ? 20 : 30

  useLayoutEffect(() => {
    light.target = target
    if (light.shadow.mapSize.x !== mapSize) {
      light.shadow.map?.dispose()
      light.shadow.map = null
      light.shadow.mapSize.set(mapSize, mapSize)
    }
    light.shadow.radius = xr ? 1.0 : 2.5
    light.shadow.autoUpdate = !low
    light.shadow.needsUpdate = true
  }, [light, target, mapSize, low, xr])

  useLayoutEffect(
    () => () => {
      light.shadow.map?.dispose()
      light.dispose()
      hemi.dispose()
      baker.dispose()
      GLOBAL_UNIFORMS.uShadowBox.value.set(0, 0, 1e9, 0)
      lightingDebug.shadowBox = null
      lightingDebug.farShadow = null
    },
    [light, hemi, baker],
  )

  useSafeFrame(
    'Lighting',
    (state) => {
      const { pos, fwd, dir3, right, upL, fwdL, c } = tmp
      getViewer(state, pos, fwd)
      const sun = GLOBAL_UNIFORMS.uSunDir.value
      // 影の箱の大きさ（高いカメラでは広げる）
      let half = baseHalf
      const camH = pos.y - Math.max(groundAt(pos.x, pos.z), 0)
      if (camH > 12) {
        state.camera.getWorldDirection(dir3)
        const hitDist = camH / Math.max(-dir3.y, 0.05)
        half = Math.min(90, Math.max(30, 0.45 * hitDist))
      }
      c.set(pos.x + fwd.x * 0.5 * half, 0, pos.z + fwd.z * 0.5 * half)
      c.y = Math.max(groundAt(c.x, c.z), 0)
      // 光の空間の texel の格子に合わせる（影のカメラの x・y 軸と同じ基底）
      fwdL.copy(sun).negate()
      right.crossVectors(UP, sun).normalize()
      upL.crossVectors(sun, right)
      const texel = (2 * half) / mapSize
      const sx = Math.round(c.dot(right) / texel) * texel
      const sy = Math.round(c.dot(upL) / texel) * texel
      const sz = c.dot(fwdL)
      c.copy(right).multiplyScalar(sx).addScaledVector(upL, sy).addScaledVector(fwdL, sz)
      target.position.copy(c)
      target.updateMatrixWorld()
      light.position.copy(c).addScaledVector(sun, 200)
      const cam = light.shadow.camera
      if (cam.right !== half) {
        cam.left = -half
        cam.right = half
        cam.top = half
        cam.bottom = -half
        cam.updateProjectionMatrix()
      }
      GLOBAL_UNIFORMS.uShadowBox.value.set(c.x, c.z, half, 0)
      const box = lightingDebug.shadowBox ?? { center: [0, 0, 0] as [number, number, number], half: 0, mapSize: 0 }
      box.center[0] = c.x
      box.center[1] = c.y
      box.center[2] = c.z
      box.half = half
      box.mapSize = mapSize
      lightingDebug.shadowBox = box
      frame.current++
      if (low && frame.current % 2 === 0) light.shadow.needsUpdate = true
      hemi.intensity = envState.ready && scene.environment ? 0 : 1
      // 遠くの影（jobs が空のときだけ、15 フレームおきに調べる）
      if (jobs.pending === 0 && frame.current >= far.current.next) {
        far.current.next = frame.current + 15
        lightingDebug.farChecks++
        const sig = baker.signature(scene)
        if (sig.key !== far.current.key) {
          far.current.key = sig.key
          baker.bake(gl, scene, sig.count)
          lightingDebug.farShadow = baker.stats
        }
      }
    },
    -1,
  )

  return (
    <>
      <primitive object={light} />
      <primitive object={target} />
      <primitive object={hemi} />
    </>
  )
}

export default Lighting
