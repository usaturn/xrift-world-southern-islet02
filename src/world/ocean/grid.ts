/**
 * 海の格子（Spec §5.C）。カメラを中心にした極座標の格子。リングの半径 r_j = A·(e^{b·j} − 1)、b = 2π/N_A で
 * セルがほぼ正方形になり、奇数のリングを半分ずらして三角形をほぼ正三角形にする。
 * high: N_A 192 × N_R 200（76.6k 三角形、半径 1800 m）、low: 128 × 140（36k）。
 * 頂点の間隔は sp = b·(r + A)（シェーダーは uOcGrid の (A, b) から求める）。
 */
import { BufferAttribute, BufferGeometry, Sphere, Vector3 } from 'three'
import type { QualityTier } from '../quality'

export const GRID_RADIUS = 1800

export interface GridParams {
  na: number
  nr: number
  /** A（m） */
  a: number
  /** b = 2π/N_A */
  b: number
}

export function gridParams(tier: QualityTier): GridParams {
  const na = tier === 'high' ? 192 : 128
  const nr = tier === 'high' ? 200 : 140
  const b = (2 * Math.PI) / na
  // 外周が GRID_RADIUS になる A（high はほぼ 2.6 m）
  const a = GRID_RADIUS / (Math.exp(b * nr) - 1)
  return { na, nr, a, b }
}

export function makeOceanGrid(p: GridParams): BufferGeometry {
  const { na, nr, a, b } = p
  const pos = new Float32Array((1 + na * nr) * 3)
  for (let j = 1; j <= nr; j++) {
    const r = a * (Math.exp(b * j) - 1)
    for (let i = 0; i < na; i++) {
      const th = (i / na) * 2 * Math.PI + (j % 2) * (Math.PI / na)
      const o = (1 + (j - 1) * na + i) * 3
      pos[o] = r * Math.cos(th)
      pos[o + 2] = r * Math.sin(th)
    }
  }
  const tris = na + (nr - 1) * na * 2
  const idx = new Uint32Array(tris * 3)
  let w = 0
  // 中心の扇（上から見て反時計回り = 法線が +y）
  for (let i = 0; i < na; i++) {
    idx[w++] = 0
    idx[w++] = 1 + ((i + 1) % na)
    idx[w++] = 1 + i
  }
  for (let j = 1; j < nr; j++) {
    for (let i = 0; i < na; i++) {
      const i0 = 1 + (j - 1) * na + i
      const i1 = 1 + (j - 1) * na + ((i + 1) % na)
      const o0 = 1 + j * na + i
      const o1 = 1 + j * na + ((i + 1) % na)
      idx[w++] = i0
      idx[w++] = i1
      idx[w++] = o0
      idx[w++] = i1
      idx[w++] = o1
      idx[w++] = o0
    }
  }
  const geo = new BufferGeometry()
  geo.setAttribute('position', new BufferAttribute(pos, 3))
  geo.setIndex(new BufferAttribute(idx, 1))
  // 法線は材質が beginnormal_vertex を差し替えて頂点で作る。ただし法線の属性が無いと three が FLAT_SHADED にして
  // vNormal を宣言しないので、値を使わない上向きの法線を 1 頂点 3 バイトで置く
  const nrm = new Int8Array((pos.length / 3) * 3)
  for (let i = 1; i < nrm.length; i += 3) nrm[i] = 127
  geo.setAttribute('normal', new BufferAttribute(nrm, 3, true))
  geo.boundingSphere = new Sphere(new Vector3(0, 0, 0), GRID_RADIUS + 10)
  return geo
}
