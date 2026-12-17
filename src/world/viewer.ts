/**
 * 見ている人の位置（Spec §4.2）。
 *
 * VR では XR のカメラが XROrigin の子になり、camera.position は部屋の中の座標になるため、
 * 海の格子・影の箱・音の聞き手は必ず getViewer を使う。カニとクロサギの脅威はアバターの位置
 * （useLocalPlayerPosition）を使う（三人称ではカメラがアバターの数 m 後ろにある）。
 */
import type { RootState } from '@react-three/fiber'
import { useUsers } from '@xrift/world-components'
import { useCallback, useRef } from 'react'
import type { Vector3 } from 'three'

/** カメラの世界座標と、水平に正規化した前方（真上・真下を向くときは −Z） */
export function getViewer(state: RootState, outPos: Vector3, outFwd: Vector3): void {
  const cam = state.camera
  cam.getWorldPosition(outPos)
  cam.getWorldDirection(outFwd)
  outFwd.y = 0
  const l = Math.hypot(outFwd.x, outFwd.z)
  if (l < 1e-6) outFwd.set(0, 0, -1)
  else outFwd.set(outFwd.x / l, 0, outFwd.z / l)
}

/** ローカルの利用者（自分のアバター）の足元の位置を out に書いて返す関数 */
export function useLocalPlayerPosition(): (out: Vector3) => Vector3 {
  const { getLocalMovement } = useUsers()
  const ref = useRef(getLocalMovement)
  ref.current = getLocalMovement
  return useCallback((out: Vector3) => {
    const p = ref.current().position
    return out.set(p.x, p.y, p.z)
  }, [])
}
