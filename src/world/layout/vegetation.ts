/**
 * 植物の配置（Spec §3.4・§5.H）。A1 が置き、H が育てる。placeVegetation は純粋関数。
 * D の地面のマスク（腐植・風下・空の見え方）と A の当たりも読むので、各項目に高さ h と半径 r を持たせる。
 *
 * A1 のスタブ: 空の配置。
 */
import type { IslandField } from '../islandField'
import type { QualityTier } from '../quality'

export type VegetationKind = 'scaevola' | 'pandanus' | 'heliotrope' | 'morningGlory' | 'grass' | 'fern'

export interface VegetationPlacement {
  kind: VegetationKind
  x: number
  y: number
  z: number
  yaw: number
  scale: number
  seed: number
  /** 高さ（m）と半径（m） */
  h: number
  r: number
  /** 当たりを持つ（低木の幹など） */
  solid: boolean
}

export interface PlacedVegetation {
  items: VegetationPlacement[]
}

export function placeVegetation(_field: IslandField, _tier: QualityTier): PlacedVegetation {
  return { items: [] }
}
