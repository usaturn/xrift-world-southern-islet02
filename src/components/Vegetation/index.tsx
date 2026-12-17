/**
 * 低木・草・グンバイヒルガオ・タコノキ・モンパノキ（Spec §5.H）。
 * World の Slot "Vegetation" の中に置く（FieldGate の中なので useIslandField() はすぐ返る）。
 *
 * - 配置は layout/vegetation.ts（placeVegetation・placeGrass）、形は shapes.ts、材質と風は materials.ts。
 * - 種ごと・形ごとに InstancedMesh（クサトベラ 3 形、モンパノキ 2 形、タコノキ 2 形、草 3 形）。グンバイヒルガオは
 *   地面に沿うので世界座標の 1 つのメッシュ。
 * - 影はクサトベラ・タコノキ・モンパノキだけが落とす（風の入った customDepthMaterial）。
 * - VR 中は草の count を半分にする（作り直さない）。
 * - 当たり（§3.6）: 高さ 1 m を超える低木に Cylinder（半径 × 0.8）、タコノキ・モンパノキは幹の周り。地面から 0.15 m 浮かせる。
 */
import { CylinderCollider, RigidBody } from '@react-three/rapier'
import { useEffect, useMemo } from 'react'
import { Color, Group, InstancedMesh, Matrix4, Mesh, Quaternion, Vector3, type BufferGeometry } from 'three'
import { useIslandField } from '../../world/islandField'
import { placeGrass, placeVegetation, type VegetationPlacement } from '../../world/layout/vegetation'
import { useQuality } from '../../world/quality'
import type { GeoBuilder } from './builder'
import { makeFoliage, type FoliageMat } from './materials'
import { buildGrassTuft, buildHeliotrope, buildMorningGlory, buildPandanus, buildScaevola, HELIO_H, PANDAN_H, SHRUB_H, SHRUB_R } from './shapes'

interface Built {
  root: Group
  dispose: () => void
  grassMeshes: InstancedMesh[]
  grassCounts: number[]
}

const Y_AXIS = new Vector3(0, 1, 0)

function instanced(
  geo: BufferGeometry,
  fm: FoliageMat,
  list: ReadonlyArray<{ x: number; y: number; z: number; yaw: number; sx: number; sy: number }>,
  shadow: boolean,
  name: string,
): InstancedMesh {
  const mesh = new InstancedMesh(geo, fm.mat, Math.max(1, list.length))
  mesh.name = name
  const m = new Matrix4()
  const q = new Quaternion()
  const p = new Vector3()
  const s = new Vector3()
  list.forEach((it, i) => {
    q.setFromAxisAngle(Y_AXIS, it.yaw)
    p.set(it.x, it.y, it.z)
    s.set(it.sx, it.sy, it.sx)
    m.compose(p, q, s)
    mesh.setMatrixAt(i, m)
  })
  mesh.count = list.length
  mesh.instanceMatrix.needsUpdate = true
  mesh.castShadow = shadow
  mesh.receiveShadow = true
  if (shadow && fm.depth) mesh.customDepthMaterial = fm.depth
  mesh.frustumCulled = false
  return mesh
}

function build(field: ReturnType<typeof useIslandField>, tier: 'high' | 'low'): Built {
  const root = new Group()
  root.name = 'vegetation'
  const geos: BufferGeometry[] = []
  const mats: FoliageMat[] = []
  const geo = (b: GeoBuilder) => {
    const g = b.toGeometry()
    geos.push(g)
    return g
  }
  const items = placeVegetation(field, tier).items
  const byKind = (k: VegetationPlacement['kind']) => items.filter((i) => i.kind === k)

  const shrubCoreMat = makeFoliage({ key: 'scaevola-core', tier, roughness: 0.95, sway: 0.05, flutter: 0, trans: new Color(0.3, 0.45, 0.1), transStrength: 0.25, shadow: true })
  const shrubMat = makeFoliage({ key: 'scaevola', tier, roughness: 0.38, sway: 0.05, flutter: 0.012, trans: new Color(0.55, 0.7, 0.15), transStrength: 0.55, shadow: true })
  const helioMat = makeFoliage({ key: 'heliotrope', tier, roughness: 0.6, sway: 0.08, flutter: 0.014, trans: new Color(0.5, 0.55, 0.35), transStrength: 0.35, shadow: true })
  const pandanMat = makeFoliage({ key: 'pandanus', tier, roughness: 0.45, sway: 0.1, flutter: 0.07, trans: new Color(0.55, 0.65, 0.12), transStrength: 0.5, shadow: true })
  const grassMat = makeFoliage({ key: 'grass', tier, roughness: 0.8, sway: 0.07, flutter: 0, trans: new Color(0.6, 0.6, 0.25), transStrength: 0.4 })
  const mgMat = makeFoliage({ key: 'morningGlory', tier, roughness: 0.35, sway: 0, flutter: 0.012, trans: new Color(0.5, 0.65, 0.15), transStrength: 0.5, world: true })
  mats.push(shrubCoreMat, shrubMat, helioMat, pandanMat, grassMat, mgMat)

  // クサトベラ（3 形）
  const nShrubShapes = 3
  for (let v = 0; v < nShrubShapes; v++) {
    const list = byKind('scaevola')
      .filter((it) => it.seed % nShrubShapes === v)
      .map((it) => ({ x: it.x, y: it.y - 0.06, z: it.z, yaw: it.yaw, sx: it.r / SHRUB_R, sy: it.h / SHRUB_H }))
    if (!list.length) continue
    const shape = buildScaevola(v)
    root.add(instanced(geo(shape.core), shrubCoreMat, list, true, `scaevolaCore${v}`))
    root.add(instanced(geo(shape.leaves), shrubMat, list, true, `scaevola${v}`))
  }
  // モンパノキ（2 形）
  for (let v = 0; v < 2; v++) {
    const list = byKind('heliotrope')
      .filter((it) => it.seed % 2 === v)
      .map((it) => ({ x: it.x, y: it.y - 0.05, z: it.z, yaw: it.yaw, sx: it.h / HELIO_H, sy: it.h / HELIO_H }))
    if (list.length) root.add(instanced(geo(buildHeliotrope(v)), helioMat, list, true, `heliotrope${v}`))
  }
  // タコノキ（2 形）
  for (let v = 0; v < 2; v++) {
    const list = byKind('pandanus')
      .filter((it) => it.seed % 2 === v)
      .map((it) => ({ x: it.x, y: it.y, z: it.z, yaw: it.yaw, sx: it.h / PANDAN_H, sy: it.h / PANDAN_H }))
    if (list.length) root.add(instanced(geo(buildPandanus(v)), pandanMat, list, true, `pandanus${v}`))
  }
  // 草（3 形）
  const grass = placeGrass(field, tier)
  const grassMeshes: InstancedMesh[] = []
  const grassCounts: number[] = []
  for (let v = 0; v < 3; v++) {
    const list = grass.filter((_, i) => i % 3 === v).map((g) => ({ x: g.x, y: g.y, z: g.z, yaw: g.yaw, sx: g.scale, sy: g.scale * (0.85 + 0.3 * g.tint) }))
    if (!list.length) continue
    const mesh = instanced(geo(buildGrassTuft(v)), grassMat, list, false, `grass${v}`)
    grassMeshes.push(mesh)
    grassCounts.push(list.length)
    root.add(mesh)
  }
  // グンバイヒルガオ（世界座標）
  const mg = new Mesh(geo(buildMorningGlory(field, items)), mgMat.mat)
  mg.name = 'morningGlory'
  mg.receiveShadow = true
  root.add(mg)

  return {
    root,
    grassMeshes,
    grassCounts,
    dispose: () => {
      for (const g of geos) g.dispose()
      for (const m of mats) {
        m.mat.dispose()
        m.depth?.dispose()
      }
      for (const c of root.children) if (c instanceof InstancedMesh) c.dispose()
    },
  }
}

interface Solid {
  key: string
  position: [number, number, number]
  halfHeight: number
  radius: number
}

function solids(items: readonly VegetationPlacement[]): Solid[] {
  const out: Solid[] = []
  items.forEach((it, i) => {
    if (!it.solid) return
    let radius = it.r * 0.8
    let hh = Math.min(it.h, 2.5) * 0.5
    if (it.kind === 'pandanus') {
      radius = 0.55
      hh = 1.2
    } else if (it.kind === 'heliotrope') {
      radius = 0.3
      hh = 1.2
    }
    out.push({ key: `${it.kind}${i}`, position: [it.x, it.y + 0.15 + hh, it.z], halfHeight: hh, radius })
  })
  return out
}

export function Vegetation() {
  const field = useIslandField()
  const { tier, xr } = useQuality()
  const built = useMemo(() => build(field, tier), [field, tier])
  const cols = useMemo(() => solids(placeVegetation(field, tier).items), [field, tier])

  useEffect(() => () => built.dispose(), [built])
  useEffect(() => {
    built.grassMeshes.forEach((m, i) => {
      m.count = xr ? Math.ceil(built.grassCounts[i] / 2) : built.grassCounts[i]
    })
  }, [built, xr])

  return (
    <>
      <primitive object={built.root} />
      <RigidBody type="fixed" colliders={false} name="vegetationSolids">
        {cols.map((c) => (
          <CylinderCollider key={c.key} args={[c.halfHeight, c.radius]} position={c.position} friction={0.6} />
        ))}
      </RigidBody>
    </>
  )
}

export default Vegetation
