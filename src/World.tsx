/**
 * 南の小島（Spec §5.A の World の骨組み）。
 *
 * - 島の計算はすべて原点に置かれる前提なので、WorldProps に position・scale を持たない（拡大・移動すると当たりと海岸の場がずれる）。
 * - 時計・当たり・境界・スポーン・光は Suspense の外（ベイクを待たない。プレイヤーが表示用のベイクの間に落ちない）。
 * - SpawnPoint は最初のフレームで姿勢を記録するので、最終の位置でマウントする（Suspense の中に入れない）。
 * - 各パッケージは Slot の中（ErrorBoundary・Suspense・温め・`?only=`/`hide=`）。
 */
import { SpawnPoint } from '@xrift/world-components'
import { Suspense, useMemo } from 'react'
import { BeachProps } from './components/BeachProps'
import { Birds } from './components/Birds'
import { Boundary } from './components/Boundary'
import { Crabs } from './components/Crabs'
import { WorldAudio } from './components/Audio'
import { Lighting } from './components/Lighting'
import { Ocean } from './components/Ocean'
import { Palms } from './components/Palms'
import { Sky } from './components/Sky'
import { TerrainVisual } from './components/Terrain'
import { TerrainCollider } from './components/Terrain/collider'
import { Vegetation } from './components/Vegetation'
import { ClockDriver } from './world/clock'
import { computeSpawn } from './world/islandField'
import { FieldGate, Slot, WarmUp } from './world/slot'

/** 島は原点に置く前提なので、外から受け取る設定は無い */
export type WorldProps = Record<string, never>

export const World: React.FC<WorldProps> = () => {
  const spawn = useMemo(computeSpawn, [])
  return (
    <group name="islet">
      <ClockDriver />
      <TerrainCollider />
      <Boundary />
      <group name="__spawn">
        <SpawnPoint position={spawn.position} yaw={spawn.yawDeg} />
      </group>
      <Lighting />
      <Suspense fallback={null}>
        <FieldGate>
          <Slot name="Sky">
            <Sky />
          </Slot>
          <Slot name="Terrain">
            <TerrainVisual />
          </Slot>
          <Slot name="Ocean">
            <Ocean />
          </Slot>
          <Slot name="Palms">
            <Palms />
          </Slot>
          <Slot name="Vegetation">
            <Vegetation />
          </Slot>
          <Slot name="BeachProps">
            <BeachProps />
          </Slot>
          <Slot name="Crabs">
            <Crabs />
          </Slot>
          <Slot name="Birds">
            <Birds />
          </Slot>
          <Slot name="Audio">
            <WorldAudio />
          </Slot>
          <WarmUp />
        </FieldGate>
      </Suspense>
    </group>
  )
}
