/**
 * ヤシ（Spec §5.E）。主役 12 本と若木 Y01、背景の 28 本、幼木 J01〜J03、芽を出した実 S01〜S03、落ちた葉、
 * 浸食崖の根。
 *
 * - 形は generator.ts（種子から作る、世界の向きで焼く）、置き場は store.ts（jobs で作る。最初の読み込みは Suspense で待つ）、
 *   段の切り替えは scene.ts（1 つの useSafeFrame、カメラに近い順位）、材質は materials.ts、当たりは colliders.tsx。
 * - bark のテクスチャは `${baseUrl}tex/1k|tex/512/palm_bark_{color,normal,arm}.jpg`。
 */
import { useLoader, useThree } from '@react-three/fiber'
import { use, useEffect, useMemo } from 'react'
import { TextureLoader } from 'three'
import { texDir, configureTexture, useAssetUrl } from '../../world/assets'
import { useIslandField } from '../../world/islandField'
import { isXr, useQuality } from '../../world/quality'
import { useSafeFrame } from '../../world/safeFrame'
import { PalmColliders } from './colliders'
import { makePalmMaterials } from './materials'
import { PalmScene, type PalmsStats } from './scene'
import { loadPalmStore } from './store'

/** stats 用（Palms がマウントされている間だけ値がある） */
export const palmsDebug: { stats: (() => PalmsStats) | null } = { stats: null }

export function Palms() {
  const field = useIslandField()
  const { tier } = useQuality()
  const gl = useThree((s) => s.gl)
  const camera = useThree((s) => s.camera)
  const url = useAssetUrl()
  const dir = texDir(tier)
  const [color, normal, arm] = useLoader(TextureLoader, [
    url(`${dir}/palm_bark_color.jpg`),
    url(`${dir}/palm_bark_normal.jpg`),
    url(`${dir}/palm_bark_arm.jpg`),
  ])
  const store = use(loadPalmStore(tier, field, camera))
  const mats = useMemo(() => {
    configureTexture(color, 'color', gl, tier)
    configureTexture(normal, 'data', gl, tier)
    configureTexture(arm, 'data', gl, tier)
    return makePalmMaterials(tier, { color, normal, arm }, gl)
  }, [tier, color, normal, arm, gl])
  const sys = useMemo(() => new PalmScene(store, mats, tier), [store, mats, tier])

  useEffect(() => {
    palmsDebug.stats = () => sys.collectStats()
    return () => {
      palmsDebug.stats = null
      sys.dispose()
    }
  }, [sys])
  useEffect(
    () => () => {
      mats.dispose()
      color.dispose()
      normal.dispose()
      arm.dispose()
    },
    [mats, color, normal, arm],
  )

  useSafeFrame('Palms', (state) => sys.update(state, isXr()))

  return (
    <>
      <primitive object={sys.root} />
      <PalmColliders />
    </>
  )
}

export default Palms
