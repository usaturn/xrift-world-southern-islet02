/**
 * ヤシの当たり（Spec §3.6）。幹に沿う 4 個の Capsule。最初の Capsule は地面の下 0.3 m から始め、幹に沿って 4 m まで
 * （傾き 22° 超は長さの 70 % まで）。半径は胸の高さの幹の半径 × 1.05。根元の Cylinder は置かない
 * （接地センサーが地面と同時に触れ、片方から離れたときに接地が偽になり、跳べなくなる）。背景のヤシにも置く。
 */
import { CapsuleCollider, RigidBody } from '@react-three/rapier'
import { useMemo } from 'react'
import { Quaternion, Vector3 } from 'three'
import { palmPlans } from '../../world/layout/palms'
import { trunkCurve } from './generator'

interface Cap {
  key: string
  position: [number, number, number]
  quaternion: [number, number, number, number]
  halfHeight: number
  radius: number
}

const UP = new Vector3(0, 1, 0)

function capsules(): Cap[] {
  const out: Cap[] = []
  for (const p of palmPlans()) {
    const curve = trunkCurve(p)
    const len = curve.getLength()
    // 地面の下 0.3 m（曲線の y = −0.3）の弧長
    let u0 = 0
    const v = new Vector3()
    for (let k = 0; k <= 200; k++) {
      curve.getPointAt(k / 200, v)
      if (v.y >= -0.3) {
        u0 = k / 200
        break
      }
    }
    const s0 = u0 * len
    const s1 = Math.min(len, p.tiltDeg > 22 ? 0.7 * len : s0 + 4)
    const a = new Vector3()
    const b = new Vector3()
    for (let i = 0; i < 4; i++) {
      curve.getPointAt((s0 + ((s1 - s0) * i) / 4) / len, a)
      curve.getPointAt((s0 + ((s1 - s0) * (i + 1)) / 4) / len, b)
      const d = b.clone().sub(a)
      const l = d.length()
      const q = new Quaternion().setFromUnitVectors(UP, d.normalize())
      const m = a.clone().add(b).multiplyScalar(0.5)
      out.push({
        key: `${p.id}:${i}`,
        position: [m.x + p.x, m.y + p.groundY, m.z + p.z],
        quaternion: [q.x, q.y, q.z, q.w],
        halfHeight: l / 2,
        radius: p.radius * 1.05,
      })
    }
  }
  return out
}

export function PalmColliders() {
  const caps = useMemo(capsules, [])
  return (
    <RigidBody type="fixed" colliders={false} name="palmTrunks">
      {caps.map((c) => (
        <CapsuleCollider key={c.key} args={[c.halfHeight, c.radius]} position={c.position} quaternion={c.quaternion} friction={0.8} />
      ))}
    </RigidBody>
  )
}
