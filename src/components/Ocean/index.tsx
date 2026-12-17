/**
 * 海・砕波・遡上面（Spec §5.C）。
 *
 * - テクスチャ（傾きの表・水の細部）を jobs で作り終えるまで Suspense で待つ。環境は envState.ready を待つ
 *   （Sky が隠されたか失敗したときは待たない）。後から envMap を入れると program が作り直されるので、決まってから材質を作る。
 * - 環境マップ: envState.oceanEnv（B の海用の PMREM）。無ければ勾配の空の PMREM を自分で作る。作れない端末は空の LUT の映り込み。
 * - 格子はカメラ（getViewer の世界座標）を中心に 0.25 m に合わせて動かす。frustumCulled = false。
 * - 水の中に入ったら（カメラの y が waterLevelAt + 0.03 より下）、カメラに付けた半径 0.3 m の覆いを出す。
 * - 人の周りの水の輪: ローカルの利用者と最大 3 人の他の利用者の位置と、前のフレームとの差の速さを uWaders に入れる。
 */
import { useThree } from '@react-three/fiber'
import { useUsers } from '@xrift/world-components'
import { use, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import { BackSide, Color, type Mesh, MeshBasicMaterial, SphereGeometry, type Texture, Vector3 } from 'three'
import { worldTime } from '../../world/clock'
import { debugHooks } from '../../world/debug'
import { canRenderHalfFloat, makeFallbackOceanEnv, type FallbackEnv } from '../../world/ocean/env'
import { gridParams, makeOceanGrid } from '../../world/ocean/grid'
import { makeOceanMaterial, makeOceanUniforms, updateOceanUniforms } from '../../world/ocean/material'
import { loadOceanTextures, releaseOceanTextures, setOceanAnisotropy } from '../../world/ocean/textures'
import { applyWaterUniforms, resetWaterUniforms } from '../../world/ocean/water'
import { useQuality } from '../../world/quality'
import { useSafeFrame } from '../../world/safeFrame'
import { getSlotStatus, subscribeSlots } from '../../world/slot'
import { envState, WATER_UNIFORMS } from '../../world/uniforms'
import { getViewer } from '../../world/viewer'
import { clearOceanViewer, setOceanViewer, waterLevelAt } from '../../world/waterSurface'
import { OceanProbes, waderProbeState } from './probes'

const SNAP = 0.25

/** 環境の待ちが終わったか（Sky の環境が準備できた、または Sky が無い・失敗した） */
function envDecided(): boolean {
  if (envState.ready) return true
  if (debugHooks.hidden.has('Sky') || debugHooks.failed.has('Slot:Sky')) return true
  const st = getSlotStatus().get('Sky')
  return st === 'hidden' || st === 'failed'
}

let envWait: Promise<void> | null = null

function waitEnv(): Promise<void> {
  if (envWait) return envWait
  envWait = new Promise<void>((resolve) => {
    let unsub: (() => void) | null = null
    const check = () => {
      if (!envDecided()) return
      unsub?.()
      envState.listeners.delete(check)
      resolve()
    }
    unsub = subscribeSlots(check)
    envState.listeners.add(check)
    check()
  })
  return envWait
}

function useEnvReady(): void {
  if (!envDecided()) use(waitEnv())
}

/** 他の利用者の数（uWaders は 4 個: ローカル + 3 人） */
const MAX_REMOTE = 3

export function Ocean() {
  const tex = use(loadOceanTextures())
  useEnvReady()
  const gl = useThree((s) => s.gl)
  const { tier, caps } = useQuality()
  const { remoteUsers, getMovement, getLocalMovement } = useUsers()

  // 環境マップ（B の海用の PMREM、無ければ自分で作る）
  const fallback = useMemo<FallbackEnv | null>(() => (envState.oceanEnv ? null : makeFallbackOceanEnv(gl)), [gl])
  useEffect(() => () => fallback?.dispose(), [fallback])
  // 材質を作る時点の環境（後から来た B の環境は下の購読で差し替える。ここで読み直すと再描画のたびに材質を作り直す）
  const envMap = useMemo<Texture | null>(() => envState.oceanEnv ?? fallback?.texture ?? null, [fallback])

  const grid = useMemo(() => gridParams(tier), [tier])
  const geometry = useMemo(() => makeOceanGrid(grid), [grid])
  const state = useMemo(() => makeOceanUniforms(tier, grid, tex.slope), [tier, grid, tex])
  const material = useMemo(() => makeOceanMaterial(tier, envMap, state.u), [tier, envMap, state])
  useEffect(
    () => () => {
      geometry.dispose()
      material.dispose()
    },
    [geometry, material],
  )

  // 後から B の海用の環境が来たら差し替える（あるかないかが変わるときだけ program を作り直す）
  useEffect(() => {
    const onEnv = () => {
      const next = envState.oceanEnv ?? fallback?.texture ?? null
      if (next === material.envMap) return
      const presence = (next === null) !== (material.envMap === null)
      material.envMap = next
      if (presence) material.needsUpdate = true
    }
    envState.listeners.add(onEnv)
    return () => {
      envState.listeners.delete(onEnv)
    }
  }, [material, fallback])

  useLayoutEffect(() => {
    applyWaterUniforms(tex.detail)
    setOceanAnisotropy(caps.maxAnisotropy)
    return () => {
      resetWaterUniforms(tex.detail)
      clearOceanViewer()
      releaseOceanTextures()
      envWait = null
    }
  }, [tex, caps])

  // 水の中に入ったときの覆い
  const cover = useMemo(() => {
    const g = new SphereGeometry(0.3, 16, 12)
    const m = new MeshBasicMaterial({
      color: new Color(0.03, 0.16, 0.18),
      side: BackSide,
      transparent: true,
      opacity: 0.85,
      depthTest: false,
      depthWrite: false,
      fog: false,
      toneMapped: false,
    })
    return { g, m }
  }, [])
  useEffect(
    () => () => {
      cover.g.dispose()
      cover.m.dispose()
    },
    [cover],
  )

  const meshRef = useRef<Mesh>(null)
  const coverRef = useRef<Mesh>(null)
  const tmp = useMemo(() => ({ pos: new Vector3(), fwd: new Vector3(), prev: new Map<string, { x: number; z: number; s: number }>() }), [])

  useSafeFrame('Ocean', (s, dt) => {
    const mesh = meshRef.current
    if (!mesh) return
    getViewer(s, tmp.pos, tmp.fwd)
    const cx = Math.round(tmp.pos.x / SNAP) * SNAP
    const cz = Math.round(tmp.pos.z / SNAP) * SNAP
    mesh.position.set(cx, 0, cz)
    setOceanViewer(cx, cz, grid.a, grid.b)
    const tAbs = worldTime.abs
    updateOceanUniforms(state.u, state.waves, tAbs)

    // 人の周りの水の輪
    const W = WATER_UNIFORMS.uWaders.value
    const step = Math.max(dt, 1e-3)
    const put = (i: number, id: string, x: number, z: number) => {
      const p = tmp.prev.get(id)
      let sp = 0
      if (p) {
        const v = Math.hypot(x - p.x, z - p.z) / step
        // 跳び（テレポート）は無視し、速さを少しならす
        sp = v > 8 ? p.s : p.s + (v - p.s) * Math.min(1, step * 6)
      }
      tmp.prev.set(id, { x, z, s: sp })
      W[i].set(x, z, worldTime.dt > 0 ? sp : 0, 1)
    }
    let n = 0
    const local = getLocalMovement()
    if (local) put(n++, '__local', local.position.x, local.position.z)
    for (const u of remoteUsers) {
      if (n >= 1 + MAX_REMOTE) break
      const m = getMovement(u.id)
      if (m) put(n++, u.id, m.position.x, m.position.z)
    }
    if (waderProbeState.active) {
      // ?probe=wader の仮の人（0.5 m/s）。最後の枠に入れる
      const i = Math.min(n, W.length - 1)
      W[i].set(waderProbeState.x, waderProbeState.z, waderProbeState.speed, 1)
      n = i + 1
    }
    for (let i = n; i < W.length; i++) W[i].set(0, 0, 0, 0)

    // 水の中の覆い
    const cv = coverRef.current
    if (cv) {
      const under = tmp.pos.y < waterLevelAt(tmp.pos.x, tmp.pos.z, tAbs) + 0.03
      cv.visible = under
      if (under) cv.position.copy(tmp.pos)
    }
  })

  return (
    <group name="ocean">
      <mesh
        ref={meshRef}
        name="ocean/surface"
        geometry={geometry}
        material={material}
        frustumCulled={false}
        renderOrder={-1}
        receiveShadow
        castShadow={false}
      />
      <mesh ref={coverRef} name="ocean/underwaterCover" geometry={cover.g} material={cover.m} frustumCulled={false} renderOrder={10} visible={false} />
      {debugHooks.probe ? <OceanProbes tier={tier} halfFloat={canRenderHalfFloat(gl)} /> : null}
    </group>
  )
}

export default Ocean
