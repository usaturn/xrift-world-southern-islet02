/**
 * World の骨組みの部品（Spec §5.A）: Slot・FieldGate・WarmUp と、プレビューが読む準備の状態。
 *
 * - Slot: ErrorBoundary（render 中の例外）と useSafeFrame の失敗の通知（SlotFailureContext）を受けて子を unmount する。
 *   パッケージごとの Suspense を持つ。子の準備ができたら、子のグループを visible = false のまま
 *   gl.compileAsync(group, camera, scene) で温めてから表示し、影を落とす物があれば影を 1 回描き直す。
 *   `?only=`・`hide=`（debugHooks.hidden）と失敗したパッケージは子を unmount する（visible = false では useFrame が動き続ける）。
 * - FieldGate: useIslandField() で場のベイクを待ち（Suspense）、海岸の場のテクスチャを共有の uniform に入れる。
 *   FieldGate は描く物すべての親なので、アンマウント（World を外す・ポータルで移る）で海岸の場のテクスチャと
 *   共有の既定のテクスチャの GPU の資源を返す（CPU の値は残り、付け直したら three が送り直す）。
 * - WarmUp: すべての Slot が落ち着いた後、Slot の温めが拾えなかった材質を 1 回 compileAsync(scene, camera) で拾う。
 */
import { useThree } from '@react-three/fiber'
import {
  Component,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ErrorInfo,
  type ReactNode,
} from 'react'
import type { DirectionalLight, Group, Mesh } from 'three'
import { debugHooks, reportOnce } from './debug'
import { useIslandField } from './islandField'
import { SlotFailureContext, useSafeFrame } from './safeFrame'
import { GLOBAL_UNIFORMS, releaseDefaultTextures } from './uniforms'

/** World が置く Slot の名前（`?only=`・`hide=` に使う） */
export const SLOT_NAMES = ['Sky', 'Terrain', 'Ocean', 'Palms', 'Vegetation', 'BeachProps', 'Crabs', 'Birds', 'Audio'] as const
export type SlotName = (typeof SLOT_NAMES)[number]

export type SlotStatus = 'pending' | 'ready' | 'failed' | 'hidden'

const slotStatus = new Map<string, SlotStatus>()
const listeners = new Set<() => void>()

function setStatus(name: string, s: SlotStatus | null): void {
  if (s === null) slotStatus.delete(name)
  else slotStatus.set(name, s)
  for (const l of listeners) l()
}

/** プレビュー用: Slot ごとの状態（読むだけ） */
export function getSlotStatus(): ReadonlyMap<string, SlotStatus> {
  return slotStatus
}

/** 登録された Slot がすべて pending でない */
export function slotsSettled(): boolean {
  if (slotStatus.size === 0) return false
  for (const s of slotStatus.values()) if (s === 'pending') return false
  return true
}

/** WarmUp の状態（プレビューが読む） */
export const warmState = { done: false }

export function subscribeSlots(cb: () => void): () => void {
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
  }
}

interface BoundaryProps {
  name: string
  onError: (slot: string, error: unknown) => void
  children: ReactNode
}

class SlotBoundary extends Component<BoundaryProps, { error: boolean }> {
  state = { error: false }

  static getDerivedStateFromError(): { error: boolean } {
    return { error: true }
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error(`[Slot:${this.props.name}] render failed; the package is unmounted.`, error, info.componentStack)
    this.props.onError(this.props.name, error)
  }

  render(): ReactNode {
    return this.state.error ? null : this.props.children
  }
}

/** 子が準備できた（Suspense が解けた）後に温めてから表示する */
function WarmGroup({ name, children }: { name: string; children: ReactNode }) {
  const ref = useRef<Group>(null)
  const gl = useThree((s) => s.gl)
  const camera = useThree((s) => s.camera)
  const scene = useThree((s) => s.scene)

  useLayoutEffect(() => {
    const g = ref.current
    if (!g) return
    let cancelled = false
    g.visible = false
    setStatus(name, 'pending')
    const finish = () => {
      if (cancelled) return
      g.visible = true
      let casts = false
      g.traverse((o) => {
        if ((o as Mesh).isMesh && o.castShadow) casts = true
      })
      // compile は customDepthMaterial を含めないので、影を 1 回描いて温める
      if (casts) {
        scene.traverse((o) => {
          const l = o as DirectionalLight
          if (l.isDirectionalLight && l.castShadow) l.shadow.needsUpdate = true
        })
      }
      setStatus(name, 'ready')
    }
    gl.compileAsync(g, camera, scene).then(finish, (error: unknown) => {
      reportOnce(`slot:compile:${name}`, `[Slot:${name}] compileAsync failed; showing without warm-up.`, error)
      finish()
    })
    return () => {
      cancelled = true
    }
  }, [gl, camera, scene, name])

  return (
    <group ref={ref} name={`slot:${name}`}>
      {children}
    </group>
  )
}

export function Slot({ name, children }: { name: SlotName; children: ReactNode }) {
  const hidden = debugHooks.hidden.has(name)
  const [failed, setFailed] = useState(false)
  const onFail = useCallback(
    (slot: string, _error: unknown) => {
      debugHooks.failed.add(`Slot:${name}`)
      if (slot !== name) debugHooks.failed.add(slot)
      setFailed(true)
    },
    [name],
  )

  useLayoutEffect(() => {
    if (hidden) setStatus(name, 'hidden')
    else if (failed) setStatus(name, 'failed')
    else if (!slotStatus.has(name) || slotStatus.get(name) !== 'ready') setStatus(name, 'pending')
    return () => setStatus(name, null)
  }, [name, hidden, failed])

  if (hidden || failed) return null
  return (
    <SlotFailureContext.Provider value={onFail}>
      <SlotBoundary name={name} onError={onFail}>
        <Suspense fallback={null}>
          <WarmGroup name={name}>{children}</WarmGroup>
        </Suspense>
      </SlotBoundary>
    </SlotFailureContext.Provider>
  )
}

/** 場のベイクを待ち、海岸の場のテクスチャを共有の uniform に入れる */
export function FieldGate({ children }: { children: ReactNode }) {
  const field = useIslandField()
  useLayoutEffect(() => {
    const G = GLOBAL_UNIFORMS
    G.uCoastA.value = field.textures.coastA
    G.uCoastB.value = field.textures.coastB
    G.uHeightHi.value = field.textures.heightHi
    return () => {
      if (G.uCoastA.value === field.textures.coastA) G.uCoastA.value = null
      if (G.uCoastB.value === field.textures.coastB) G.uCoastB.value = null
      if (G.uHeightHi.value === field.textures.heightHi) G.uHeightHi.value = null
    }
  }, [field])
  // 場はモジュールに 1 つで作り直さない（CPU の値は残す）。GPU の資源だけを返し、付け直したら three が送り直す。
  // Suspense で隠れたときに走らないよう、passive の effect で行う
  useEffect(
    () => () => {
      field.textures.coastA.dispose()
      field.textures.coastB.dispose()
      field.textures.heightHi.dispose()
      releaseDefaultTextures()
    },
    [field],
  )
  return <>{children}</>
}

/** すべての Slot が落ち着いたら、シーン全体を 1 回 compileAsync で温める */
export function WarmUp() {
  const gl = useThree((s) => s.gl)
  const camera = useThree((s) => s.camera)
  const scene = useThree((s) => s.scene)
  const started = useRef(false)

  useLayoutEffect(() => {
    warmState.done = false
    return () => {
      warmState.done = false
      started.current = false
    }
  }, [])

  useSafeFrame('WarmUp', () => {
    if (started.current || !slotsSettled()) return
    started.current = true
    gl.compileAsync(scene, camera).then(
      () => {
        warmState.done = true
      },
      (error: unknown) => {
        reportOnce('warmup', '[WarmUp] compileAsync failed.', error)
        warmState.done = true
      },
    )
  })
  return null
}
