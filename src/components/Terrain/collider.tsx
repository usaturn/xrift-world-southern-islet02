/**
 * 地面の当たり（Spec §3.6・§5.A）。高さ関数から同期的に作る（ベイクを待たない。Suspense の外に置く）。
 *
 * - TrimeshCollider、1 m 格子。立ち入りの壁の多角形を外側へ 2.5 m 広げた領域（多角形の内側、または辺までの距離が
 *   2.5 m 未満）に中心が入る 1 m セルのすべて。
 * - 岬の中心 (48, 8) から 12 m 以内のセルは 0.5 m の 4 つに分ける。その隣の 1 m セルは、分けたセルと接する辺の中点を
 *   加えた扇形にする（T 字の継ぎ目を作らない。FIX_INTERNAL_EDGES は頂点を共有する辺だけを内側の辺として扱う）。
 * - 上から見て反時計回りに巻き（法線 +Y）、生成時に最初の三角形の外積の y > 0 を確かめる。
 * - 高さは解析関数 height（岩の足元の台は入れない。岩は G の hull の当たり）。
 * - friction 1.0、フラグ TriMeshFlags.FIX_INTERNAL_EDGES。HeightfieldCollider は使わない（接地センサーが反応しない）。
 *
 * プレイヤーが地面を抜けないための 2 つの処置（Spec に無い追加。PlayerSafety）。対象は、動く体のうちセンサーでない
 * カプセルの当たりを持つもの（プレイヤー）:
 * - soft CCD（setSoftCcdPrediction 2.5 m）。trimesh は厚みが無く、@react-three/rapier の timeStep "vary" は 1 回の
 *   物理の刻みを 0.5 s まで許す。開発ページ（SwiftShader、1 フレーム 150〜500 ms）でスポーンで跳ぶと、これが無いと
 *   3 回に 1〜2 回、着地の 1 回の刻みでカプセルが面の下へ抜けて落ちた（2026-12-17）。通常の CCD（enableCcd）は
 *   地面に触れたまま動く体の歩きを止めたので使わない。地面の下に箱の受けを置く案は、抜けたカプセルが箱と trimesh に
 *   挟まって動けなくなったので採らない。
 * - soft CCD は予測の接触なので、1 フレームが長い（300 ms が続く）と陸の上を歩くだけでも抜けることがあった
 *   （レビュー、2026-12-17）。Quest や中位のスマートフォンではシェーダーのコンパイルで 100〜500 ms 止まる（Spec §5.A）。
 *   そこで物理の 1 回の刻みの後ごとに、体の真上から地面の当たりだけへ下向きの ray を撃ち、カプセルの下端が地面より
 *   LIFT_DEPTH より深く入っていたら、地面の上（下端 + 2 cm）へ戻して下向きの速さを 0 にする。地形は高さの関数なので、
 *   地面の下にいてよい場所は無い。ray が当たらない所（壁の外の当たりの無い所）では何もしない（落ちて
 *   respawnThreshold で戻る）。
 */
import {
  RigidBody,
  TrimeshCollider,
  useAfterPhysicsStep,
  useBeforePhysicsStep,
  useRapier,
  type RapierCollider,
} from '@react-three/rapier'
import { useMemo, useRef, type RefObject } from 'react'
import { height, wadeBoundary } from '../../world/islandField'
import { OUTCROP } from '../../world/layout/core'

const EXPAND = 2.5
const FINE_R = 12
/** プレイヤーの soft CCD の予測距離（m）。1 回の刻み 0.5 s × 5 m/s */
const SOFT_CCD = 2.5
/**
 * カプセルの下端がこの深さより地面の当たりの下に入ったら戻す（m）。ふだんの押し込みは数 mm で、1 フレーム 220 ms でも
 * 0.3 m 沈んでから戻った。カプセルの下の半球の中心（下端の 0.4 m 上）が面の下へ入ると押し出しの向きが下になるので、
 * その前に戻す
 */
const LIFT_DEPTH = 0.25
/** 地面を探す ray の始まりの高さ（m。地形の最も高い所は約 5 m） */
const RAY_TOP = 60

export interface ColliderMeshStats {
  vertices: number
  triangles: number
  fineCells: number
  fanCells: number
  ccdBodies: number
  /** PlayerSafety が地面の下から戻した回数 */
  lifts: number
  buildMs: number
}

export const colliderStats: { value: ColliderMeshStats | null } = { value: null }

export function buildColliderMesh(): { vertices: Float32Array; indices: Uint32Array } {
  const t0 = performance.now()
  const poly = wadeBoundary()
  let maxR = 0
  for (const [x, z] of poly) maxR = Math.max(maxR, Math.hypot(x, z))
  const lim = Math.ceil(maxR + EXPAND + 2)
  const n = 2 * lim
  // セル (i, j) は [i − lim, i − lim + 1) × [j − lim, j − lim + 1)
  const cellIn = new Uint8Array(n * n)
  // 多角形は原点からの半直線で作ったので原点について星形。点の方位の辺 (k, k+1) との交点までの距離で内外を決め、
  // 外なら近くの辺（±4 本）までの距離を測る
  const N = poly.length
  const segDist = (x: number, z: number, k: number) => {
    const [ax, az] = poly[((k % N) + N) % N]
    const [bx, bz] = poly[(((k + 1) % N) + N) % N]
    const ex = bx - ax
    const ez = bz - az
    const l2 = ex * ex + ez * ez
    let t = l2 > 0 ? ((x - ax) * ex + (z - az) * ez) / l2 : 0
    t = t < 0 ? 0 : t > 1 ? 1 : t
    return Math.hypot(x - ax - ex * t, z - az - ez * t)
  }
  for (let j = 0; j < n; j++) {
    const cz = j - lim + 0.5
    for (let i = 0; i < n; i++) {
      const cx = i - lim + 0.5
      const r = Math.hypot(cx, cz)
      if (r > maxR + EXPAND) continue
      const th = Math.atan2(cz, cx)
      const k = Math.floor(((th + Math.PI) / (2 * Math.PI)) * N) % N
      const [ax, az] = poly[k]
      const [bx, bz] = poly[(k + 1) % N]
      // 半直線 r·(cos, sin) と辺 A→B の交点までの距離 = cross(A, B − A) / cross(dir, B − A)
      const dx = cx / r
      const dz = cz / r
      const ex = bx - ax
      const ez = bz - az
      const rEdge = (ax * ez - az * ex) / (dx * ez - dz * ex)
      let inside = r < rEdge
      if (!inside && r < rEdge + 12) {
        for (let q = k - 4; q <= k + 4 && !inside; q++) if (segDist(cx, cz, q) < EXPAND) inside = true
      }
      if (inside) cellIn[j * n + i] = 1
    }
  }
  const isFine = (i: number, j: number) => {
    const cx = i - lim + 0.5 - OUTCROP.x
    const cz = j - lim + 0.5 - OUTCROP.z
    return cx * cx + cz * cz < FINE_R * FINE_R
  }
  const fineIn = (i: number, j: number) => i >= 0 && j >= 0 && i < n && j < n && cellIn[j * n + i] === 1 && isFine(i, j)

  // 頂点は 0.5 m の格子で共有する（番号 + 1 を入れる。0 は未作成）
  const n2 = 2 * n + 1
  const vIndex = new Int32Array(n2 * n2)
  const verts: number[] = []
  const vert = (x2: number, z2: number) => {
    // x2・z2 は 0.5 m 単位の整数（−2·lim〜2·lim）
    const k = (z2 + 2 * lim) * n2 + (x2 + 2 * lim)
    let id = vIndex[k] - 1
    if (id < 0) {
      id = verts.length / 3
      const x = x2 / 2
      const z = z2 / 2
      verts.push(x, height(x, z), z)
      vIndex[k] = id + 1
    }
    return id
  }
  const idx: number[] = []
  let fineCells = 0
  let fanCells = 0
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      if (!cellIn[j * n + i]) continue
      const x2 = (i - lim) * 2
      const z2 = (j - lim) * 2
      if (isFine(i, j)) {
        fineCells++
        for (let b = 0; b < 2; b++) {
          for (let a = 0; a < 2; a++) {
            const p00 = vert(x2 + a, z2 + b)
            const p01 = vert(x2 + a, z2 + b + 1)
            const p11 = vert(x2 + a + 1, z2 + b + 1)
            const p10 = vert(x2 + a + 1, z2 + b)
            idx.push(p00, p01, p11, p00, p11, p10)
          }
        }
        continue
      }
      const left = fineIn(i - 1, j)
      const top = fineIn(i, j + 1)
      const right = fineIn(i + 1, j)
      const bottom = fineIn(i, j - 1)
      const p00 = vert(x2, z2)
      const p01 = vert(x2, z2 + 2)
      const p11 = vert(x2 + 2, z2 + 2)
      const p10 = vert(x2 + 2, z2)
      if (!left && !top && !right && !bottom) {
        idx.push(p00, p01, p11, p00, p11, p10)
        continue
      }
      // 扇形: (i, j) → (i, j+1) → (i+1, j+1) → (i+1, j) の順（上から見て反時計回り）に、細かい側の辺の中点を挟む
      fanCells++
      const ring: number[] = [p00]
      if (left) ring.push(vert(x2, z2 + 1))
      ring.push(p01)
      if (top) ring.push(vert(x2 + 1, z2 + 2))
      ring.push(p11)
      if (right) ring.push(vert(x2 + 2, z2 + 1))
      ring.push(p10)
      if (bottom) ring.push(vert(x2 + 1, z2))
      const c = vert(x2 + 1, z2 + 1)
      for (let k = 0; k < ring.length; k++) idx.push(c, ring[k], ring[(k + 1) % ring.length])
    }
  }
  const vertices = new Float32Array(verts)
  const indices = new Uint32Array(idx)
  // 巻きの確認: 最初の三角形の外積の y > 0
  if (indices.length >= 3) {
    const p = (k: number) => [vertices[k * 3], vertices[k * 3 + 1], vertices[k * 3 + 2]]
    const [a, b, c] = [p(indices[0]), p(indices[1]), p(indices[2])]
    const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]]
    const e2 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]]
    const ny = e1[2] * e2[0] - e1[0] * e2[2]
    if (!(ny > 0)) console.error('[TerrainCollider] the first triangle faces down; the winding is reversed.')
  }
  colliderStats.value = {
    vertices: vertices.length / 3,
    triangles: indices.length / 3,
    fineCells,
    fanCells,
    ccdBodies: 0,
    lifts: 0,
    buildMs: Math.round(performance.now() - t0),
  }
  return { vertices, indices }
}

interface TrackedBody {
  handle: number
  /** 体の原点からカプセルの下端までの高さ（m） */
  feet: number
}

/**
 * プレイヤー（動く体のうち、センサーでないカプセルの当たりを持つもの）に soft CCD を立て、物理の刻みの後ごとに
 * 地面の下へ抜けていたら戻す（冒頭の説明）。体は後から作られる（リスポーン・アバターの差し替え）ことがあるので、
 * 物理の 30 刻みおきに探し直す。
 */
function PlayerSafety({ terrain }: { terrain: RefObject<RapierCollider | null> }) {
  const { world, rapier } = useRapier()
  const steps = useRef(0)
  const tracked = useRef<TrackedBody[]>([])
  const ray = useMemo(() => new rapier.Ray({ x: 0, y: RAY_TOP, z: 0 }, { x: 0, y: -1, z: 0 }), [rapier])

  useBeforePhysicsStep(() => {
    if (steps.current++ % 30 !== 0) return
    const list: TrackedBody[] = []
    world.forEachRigidBody((b) => {
      if (!b.isDynamic()) return
      for (let i = 0; i < b.numColliders(); i++) {
        const c = b.collider(i)
        if (c.isSensor() || c.shape.type !== rapier.ShapeType.Capsule) continue
        if (b.softCcdPrediction() < SOFT_CCD) {
          b.setSoftCcdPrediction(SOFT_CCD)
          if (colliderStats.value) colliderStats.value.ccdBodies++
        }
        list.push({ handle: b.handle, feet: b.translation().y - c.translation().y + c.halfHeight() + c.radius() })
        return
      }
    })
    tracked.current = list
  })

  useAfterPhysicsStep(() => {
    const ground = terrain.current
    if (!ground || tracked.current.length === 0) return
    for (const t of tracked.current) {
      const b = world.getRigidBody(t.handle)
      if (!b || !b.isDynamic()) continue
      const p = b.translation()
      ray.origin.x = p.x
      ray.origin.y = RAY_TOP
      ray.origin.z = p.z
      const toi = ground.castRay(ray, RAY_TOP + 60, true)
      if (toi < 0) continue
      const surface = RAY_TOP - toi
      if (p.y - t.feet >= surface - LIFT_DEPTH) continue
      b.setTranslation({ x: p.x, y: surface + t.feet + 0.02, z: p.z }, true)
      const v = b.linvel()
      if (v.y < 0) b.setLinvel({ x: v.x, y: 0, z: v.z }, true)
      if (colliderStats.value) colliderStats.value.lifts++
    }
  })
  return null
}

export function TerrainCollider() {
  const { rapier } = useRapier()
  const ground = useRef<RapierCollider | null>(null)
  const mesh = useMemo(buildColliderMesh, [])
  const args = useMemo(
    () => [mesh.vertices, mesh.indices, rapier.TriMeshFlags.FIX_INTERNAL_EDGES] as unknown as [Float32Array, Uint32Array],
    [mesh, rapier],
  )
  return (
    <>
      <RigidBody type="fixed" colliders={false} name="terrainCollider">
        <TrimeshCollider ref={ground} args={args} friction={1.0} restitution={0} />
      </RigidBody>
      <PlayerSafety terrain={ground} />
    </>
  )
}
