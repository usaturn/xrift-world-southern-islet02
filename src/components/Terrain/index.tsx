/**
 * 地形の表示（Spec §5.A・§5.D）。メッシュは A（mesh.ts）、材質は A の仮の材質の後 D（material.ts）。
 * FieldGate の中で使う（場のベイクを待ってから作る）。1 つの BufferGeometry、1 回の描画。
 * メッシュは jobs で区切って作り、use(promise) で待つ（Slot の Suspense）。
 */
import { use, useEffect, useMemo } from 'react'
import { useIslandField } from '../../world/islandField'
import { useQuality } from '../../world/quality'
import { useMaterialArrays } from '../../world/textureArrays'
import { makeTerrainMaterial } from './material'
import { loadTerrainGeometry } from './mesh'

export function TerrainVisual() {
  const field = useIslandField()
  const { tier } = useQuality()
  const arrays = useMaterialArrays()
  const { geometry } = use(loadTerrainGeometry(field, tier))
  const material = useMemo(() => makeTerrainMaterial(tier, arrays.normal, arrays.layer.sand_dry), [tier, arrays])
  // unmount では GPU の buffer だけを返す（キャッシュした BufferGeometry は次に描くときに送り直される）
  useEffect(() => () => geometry.dispose(), [geometry])
  useEffect(() => () => material.dispose(), [material])
  return <mesh name="terrain" geometry={geometry} material={material} receiveShadow castShadow={false} frustumCulled={false} />
}

export default TerrainVisual
