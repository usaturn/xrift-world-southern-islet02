/**
 * 立ち入りの境界の壁（Spec §3.6）。見た目は無い。
 *
 * 原点からの 128 本の半直線で、汀線から沖へ進んで最初に H < −0.9 になる点の多角形（islandField.wadeBoundary）の
 * 辺ごとに CuboidCollider（y ∈ [−2.5, +3.5]、中心 y 0.5・半高 3、隣と 0.3 m 重ねる）。内側の面を多角形の辺に置く。
 *
 * 厚さは Spec の 0.4 m ではなく、外側へ最大 WALL_THICK（6 m）。@react-three/rapier の timeStep "vary" は 1 回の
 * 物理の刻みを 0.5 s まで許し、5 m/s で歩くと 1 回で 2.5 m 進む。開発ページ（SwiftShader、1 フレーム 150〜320 ms）で
 * 0.4 m の壁をすり抜けた（2026-12-17）。押し戻しは近い面へ向くので、1 回の刻みで中心が壁の厚みの半分より奥へ
 * 入らないよう 6 m にする。凹んだ角で箱が多角形の内側へ食い込まないよう、辺ごとに、多角形の内側（辺から 5 cm より
 * 奥）の点が箱に入らない厚さまで減らす（下限 0.4 m）。
 *
 * 壁とセンサーの交わりは数えない（noSensor.ts）。壁に押し付けて足元のセンサーが壁に触れて離れると、地面の上に
 * 立ったまま接地が false になり、跳べなくなった（2026-12-17、開発ページ）。
 */
import { CuboidCollider, RigidBody } from '@react-three/rapier'
import { useMemo } from 'react'
import { distanceToPolygon, insideWade, wadeBoundary } from '../../world/islandField'
import { useNoSensorBody } from './noSensor'

const WALL_THICK = 6
const WALL_MIN = 0.4
const SAMPLE = 0.25

interface Wall {
  position: [number, number, number]
  rotationY: number
  half: [number, number, number]
}

export function buildWalls(): Wall[] {
  const poly = wadeBoundary()
  const walls: Wall[] = []
  for (let i = 0; i < poly.length; i++) {
    const [x0, z0] = poly[i]
    const [x1, z1] = poly[(i + 1) % poly.length]
    const dx = x1 - x0
    const dz = z1 - z0
    const L = Math.hypot(dx, dz)
    if (L < 1e-3) continue
    const mx = 0.5 * (x0 + x1)
    const mz = 0.5 * (z0 + z1)
    // 辺の法線のうち、原点から離れる向き
    let nx = dz / L
    let nz = -dx / L
    if (nx * mx + nz * mz < 0) {
      nx = -nx
      nz = -nz
    }
    // 外側へ SAMPLE ずつ、箱の幅（辺 + 両端 0.15 m）の点を調べ、多角形の内側の点に当たる手前までを厚さにする
    const tx = dx / L
    const tz = dz / L
    let thick = WALL_THICK
    for (let depth = SAMPLE; depth <= WALL_THICK + 1e-6; depth += SAMPLE) {
      let hit = false
      for (let a = -(L / 2 + 0.15); a <= L / 2 + 0.15 + 1e-6 && !hit; a += SAMPLE) {
        const px = mx + tx * a + nx * depth
        const pz = mz + tz * a + nz * depth
        hit = insideWade(px, pz) && distanceToPolygon(poly, px, pz) > 0.05
      }
      if (hit) {
        thick = Math.max(WALL_MIN, depth - SAMPLE)
        break
      }
    }
    walls.push({
      position: [mx + nx * thick * 0.5, 0.5, mz + nz * thick * 0.5],
      rotationY: Math.atan2(-dz, dx),
      half: [L / 2 + 0.15, 3, thick * 0.5],
    })
  }
  return walls
}

/** 開発用: 壁の数と厚さの範囲 */
export const boundaryStats: { walls: number; minThick: number; maxThick: number } = { walls: 0, minThick: 0, maxThick: 0 }

export function Boundary() {
  const { body, collider: colliderRef } = useNoSensorBody()
  const walls = useMemo(() => {
    const w = buildWalls()
    const t = w.map((x) => x.half[2] * 2)
    boundaryStats.walls = w.length
    boundaryStats.minThick = +Math.min(...t).toFixed(2)
    boundaryStats.maxThick = +Math.max(...t).toFixed(2)
    return w
  }, [])
  return (
    <RigidBody ref={body} type="fixed" colliders={false} name="boundary">
      {walls.map((w, i) => (
        <CuboidCollider
          key={i}
          ref={colliderRef}
          args={w.half}
          position={w.position}
          rotation={[0, w.rotationY, 0]}
          friction={0}
          restitution={0}
        />
      ))}
    </RigidBody>
  )
}

export default Boundary
