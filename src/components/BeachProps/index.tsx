/**
 * 浜の小物と岩（Spec §5.G）。FieldGate の中で使う（場のベイクを待ってから作る）。
 *
 * - 貝・サンゴ片と漂着物・ヤシの実・海藻・シーグラスはそれぞれ 1 回の描画（build.ts で jobs に区切って作る）。
 * - 瓶・浮き球・浮かぶ瓶は glass.tsx、岩・ビーチロック・潮だまりは rocks.tsx、流木・小枝・クモガイは wood.tsx。
 * - 砂のスカート（D の islSandAlbedo で塗る）と接触の影（A の ContactShadows）。
 * - ?probe=grounding のとき、物ごとの頂点の見えないメッシュに userData.grounding を付ける（N11）。
 */
import { useThree } from '@react-three/fiber'
import { use, useEffect, useMemo } from 'react'
import { BufferAttribute, BufferGeometry, Mesh, MeshBasicMaterial } from 'three'
import { ContactShadows, type ContactItem } from '../../world/contactShadow'
import { debugHooks } from '../../world/debug'
import { useIslandField } from '../../world/islandField'
import { placeProps } from '../../world/layout/props'
import { bindSandArrays } from '../../world/glsl/sand.glsl'
import { useQuality } from '../../world/quality'
import { useMaterialArrays } from '../../world/textureArrays'
import { buildSkirts, loadSmallProps, type ProbeItem, type SkirtSource } from './build'
import { GlassProps, glassContacts, glassSkirts } from './glass'
import { makeDebrisMaterial, makeRule30Texture, makeSeaGlassMaterial, makeSeaweedMaterial, makeShellMaterial, makeSkirtMaterial } from './materials'
import { Rocks } from './rocks'
import { useWoodData, WoodProps, woodSkirts } from './wood'

export function BeachProps() {
  const field = useIslandField()
  const { tier } = useQuality()
  const gl = useThree((s) => s.gl)
  const placed = useMemo(() => placeProps(field, tier), [field, tier])
  const probe = debugHooks.probe === 'grounding'
  const small = use(loadSmallProps(field, placed, tier, probe))

  const rule30 = useMemo(makeRule30Texture, [])
  const mats = useMemo(
    () => ({
      shell: makeShellMaterial(tier, rule30),
      debris: makeDebrisMaterial(tier),
      seaweed: makeSeaweedMaterial(tier),
      seaGlass: makeSeaGlassMaterial(tier),
    }),
    [tier, rule30],
  )
  // スカートは D の islSandAlbedo で塗るので、配列テクスチャを入れる（Terrain が無い preview でも同じ色になる）
  const arrays = useMaterialArrays()
  useMemo(() => bindSandArrays({ color: arrays.color, normal: arrays.normal, arm: arrays.arm }), [arrays])
  const msaa = gl.getContextAttributes()?.antialias === true
  const skirtMat = useMemo(() => makeSkirtMaterial(tier, msaa), [tier, msaa])
  const skirtSources = useMemo<SkirtSource[]>(() => [...small.skirts, ...glassSkirts(placed), ...woodSkirts(placed)], [small, placed])
  const skirts = useMemo(() => buildSkirts(field, skirtSources, tier), [field, skirtSources, tier])
  const wood = useWoodData(placed)
  const glassC = useMemo(() => glassContacts(field, placed, tier, probe), [field, placed, tier, probe])
  const contacts = useMemo<ContactItem[]>(() => [...small.contacts, ...glassC, ...wood.built.contacts].map((c) => ({ ...c })), [small, glassC, wood])

  useEffect(() => () => rule30.dispose(), [rule30])
  useEffect(
    () => () => {
      for (const m of Object.values(mats)) m.dispose()
    },
    [mats],
  )
  useEffect(() => () => skirtMat.dispose(), [skirtMat])
  useEffect(() => () => skirts.dispose(), [skirts])
  useEffect(
    () => () => {
      for (const g of [small.shells, small.debris, small.coconuts, small.seaweed, small.seaGlass]) g.dispose()
    },
    [small],
  )

  return (
    <group name="beachProps">
      <mesh name="props/shells" geometry={small.shells} material={mats.shell} receiveShadow />
      <mesh name="props/debris" geometry={small.debris} material={mats.debris} receiveShadow />
      <mesh name="props/coconuts" geometry={small.coconuts} material={mats.debris} castShadow receiveShadow />
      <mesh name="props/seaweed" geometry={small.seaweed} material={mats.seaweed} receiveShadow />
      <mesh name="props/seaglass" geometry={small.seaGlass} material={mats.seaGlass} receiveShadow />
      <mesh name="props/skirts" geometry={skirts} material={skirtMat} receiveShadow renderOrder={msaa ? 1 : -3} />
      <ContactShadows items={contacts} />
      <GlassProps placed={placed} />
      <WoodProps data={wood} />
      <Rocks />
      {probe ? <GroundingProbes items={small.probes} /> : null}
    </group>
  )
}

/** 接地の検査（?probe=grounding）: 物ごとの頂点の見えないメッシュ */
function GroundingProbes({ items }: { items: ProbeItem[] }) {
  const group = useMemo(() => {
    const mat = new MeshBasicMaterial()
    const meshes: Mesh[] = []
    for (const it of items) {
      const g = new BufferGeometry()
      g.setAttribute('position', new BufferAttribute(it.positions, 3))
      g.computeBoundingBox()
      const m = new Mesh(g, mat)
      m.name = it.label
      m.visible = false
      m.userData.grounding = { label: it.label }
      meshes.push(m)
    }
    return { mat, meshes }
  }, [items])
  useEffect(
    () => () => {
      for (const m of group.meshes) m.geometry.dispose()
      group.mat.dispose()
    },
    [group],
  )
  return (
    <group name="props/groundingProbes">
      {group.meshes.map((m) => (
        <primitive key={m.uuid} object={m} />
      ))}
    </group>
  )
}

export default BeachProps
