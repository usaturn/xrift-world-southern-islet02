/**
 * 鳥（Spec §5.H）。オオグンカンドリとシロアジサシ。種ごとに InstancedMesh 1 つ（2 回の描画）、影は落とさない。
 * World の Slot "Birds" の中に置く。
 *
 * - 位置・向き・傾き・翼の角度は layout/birds.ts の birdPositions(サーバー時刻) から毎フレーム求める（どの端末でも同じ）。
 * - 羽ばたきは頂点シェーダーで、胴から離れた頂点（|x| が BIRD_X0 より外）を胴の軸まわりに aWing × smoothstep で回す。
 *   翼の角度はインスタンスの属性 aWing（CPU で求めて毎フレーム書く）。
 * - low ティアはグンカンドリ 2 羽・シロアジサシ 2 羽（並びの先頭から）。
 */
import { useEffect, useMemo } from 'react'
import {
  DoubleSide,
  DynamicDrawUsage,
  Euler,
  InstancedBufferAttribute,
  InstancedMesh,
  Matrix4,
  MeshStandardMaterial,
  Quaternion,
  Vector3,
} from 'three'
import { worldTime } from '../../world/clock'
import { BIRD_COUNT, birdPositions, type BirdPose, type BirdSpecies } from '../../world/layout/birds'
import { useQuality } from '../../world/quality'
import { useSafeFrame } from '../../world/safeFrame'
import { patchMaterial } from '../../world/shaderPatch'
import { buildBird, FRIGATE, TERN, type BirdShape } from './shape'

const WING_PARS = /* glsl */ `
attribute float aWing;
`

const WING_VERTEX = /* glsl */ `
{
  float bx = abs(transformed.x);
  float ba = aWing * smoothstep(BIRD_X0, BIRD_X1, bx);
  float bc = cos(ba);
  float bs = sin(ba);
  float nx = bx * bc - transformed.y * bs;
  float ny = bx * bs + transformed.y * bc;
  transformed.x = sign(transformed.x) * nx;
  transformed.y = ny;
}
`

function makeFlock(shape: BirdShape, count: number, tier: 'high' | 'low') {
  const geo = buildBird(shape).toGeometry()
  const wing = new InstancedBufferAttribute(new Float32Array(count), 1)
  wing.setUsage(DynamicDrawUsage)
  geo.setAttribute('aWing', wing)
  const mat = new MeshStandardMaterial({ vertexColors: true, roughness: 0.75, metalness: 0, side: DoubleSide })
  patchMaterial(mat, {
    key: `birds/${shape.key}`,
    tier,
    features: ['srgbVertexColor'],
    defines: { BIRD_X0: shape.flapX0.toFixed(4), BIRD_X1: shape.flapX1.toFixed(4) },
    inject: [
      { stage: 'vertex', anchor: '#include <common>', where: 'after', code: WING_PARS, label: 'bird-pars' },
      { stage: 'vertex', anchor: '#include <begin_vertex>', where: 'after', code: WING_VERTEX, label: 'bird-wing' },
    ],
  })
  const mesh = new InstancedMesh(geo, mat, count)
  mesh.name = `birds-${shape.key}`
  mesh.frustumCulled = false
  mesh.castShadow = false
  mesh.receiveShadow = false
  mesh.instanceMatrix.setUsage(DynamicDrawUsage)
  return { mesh, wing, geo, mat }
}

export function Birds() {
  const { tier } = useQuality()
  const flocks = useMemo(() => {
    const nF = tier === 'low' ? 2 : BIRD_COUNT.frigatebird
    const nT = tier === 'low' ? 2 : BIRD_COUNT.whiteTern
    return { frigatebird: makeFlock(FRIGATE, nF, tier), whiteTern: makeFlock(TERN, nT, tier) }
  }, [tier])
  useEffect(
    () => () => {
      for (const f of [flocks.frigatebird, flocks.whiteTern]) {
        f.geo.dispose()
        f.mat.dispose()
        f.mesh.dispose()
      }
    },
    [flocks],
  )

  const tmp = useMemo(
    () => ({ poses: [] as BirdPose[], m: new Matrix4(), q: new Quaternion(), e: new Euler(0, 0, 0, 'YXZ'), p: new Vector3(), s: new Vector3(1, 1, 1) }),
    [],
  )

  useSafeFrame('Birds', () => {
    const n = birdPositions(worldTime.abs, tmp.poses)
    const idx: Record<BirdSpecies, number> = { frigatebird: 0, whiteTern: 0 }
    for (let k = 0; k < n; k++) {
      const b = tmp.poses[k]
      const f = flocks[b.species]
      const i = idx[b.species]
      if (i >= f.mesh.count) continue
      idx[b.species] = i + 1
      tmp.e.set(0, b.heading, b.bank, 'YXZ')
      tmp.q.setFromEuler(tmp.e)
      tmp.p.set(b.x, b.y, b.z)
      tmp.m.compose(tmp.p, tmp.q, tmp.s)
      f.mesh.setMatrixAt(i, tmp.m)
      f.wing.array[i] = b.wing
    }
    for (const f of [flocks.frigatebird, flocks.whiteTern]) {
      f.mesh.instanceMatrix.needsUpdate = true
      f.wing.needsUpdate = true
    }
  })

  return (
    <>
      <primitive object={flocks.frigatebird.mesh} />
      <primitive object={flocks.whiteTern.mesh} />
    </>
  )
}

export default Birds
