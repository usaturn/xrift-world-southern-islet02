/**
 * センサーと交わりを数えない固定の当たり（立ち入りの壁）。
 *
 * 開発環境のプレイヤー（DevEnvironment の PhysicsPlayer）の接地は、足元のセンサーの onIntersectionEnter で true、onIntersectionExit で
 * false の 1 つの旗で、相手の当たりを区別しない。地面の trimesh の上に立ったまま、足元のセンサーが別の当たり（壁）に
 * 触れて離れると、接地が false のまま残り、跳べなくなる（2026-12-17、開発ページで壁際で起きた）。
 *
 * 使い方: 戻り値の body を RigidBody の ref に、collider を各 Collider の ref に渡す。各 Collider に
 * ActiveHooks.FILTER_INTERSECTION_PAIRS を立て、useFilterIntersectionPair でこの体の組を落とす。
 * ホストの @react-three/rapier にこのフックが無ければ何もしない（Module Federation で共有するため）。
 */
import * as R3R from '@react-three/rapier'
import { type RapierCollider, type RapierRigidBody, useRapier } from '@react-three/rapier'
import { type RefObject, useCallback, useRef } from 'react'

type FilterHook = (cb: (c1: number, c2: number, b1: number, b2: number) => boolean) => void
const useFilterIntersectionPair: FilterHook =
  typeof (R3R as { useFilterIntersectionPair?: FilterHook }).useFilterIntersectionPair === 'function'
    ? (R3R as { useFilterIntersectionPair: FilterHook }).useFilterIntersectionPair
    : () => {}

export function useNoSensorBody(): {
  body: RefObject<RapierRigidBody | null>
  collider: (c: RapierCollider | null) => void
} {
  const { rapier } = useRapier()
  const body = useRef<RapierRigidBody | null>(null)
  useFilterIntersectionPair((_c1, _c2, b1, b2) => {
    const h = body.current?.handle
    return h === undefined || (b1 !== h && b2 !== h)
  })
  const collider = useCallback(
    (c: RapierCollider | null) => {
      c?.setActiveHooks(rapier.ActiveHooks.FILTER_INTERSECTION_PAIRS)
    },
    [rapier],
  )
  return { body, collider }
}
