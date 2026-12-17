/**
 * 鳥の位置（Spec §5.H）。A1 のスタブ、H が書く。どの端末でも同じ位置になるよう abs の関数で動かす。
 * I の音もこれを使う。
 *
 * birdPositions(tAbs, out): out[i] に i 番目の鳥の位置と向きを書き、書いた数を返す。
 * 並びはグンカンドリ（high 3）→ シロアジサシ（high 5）。
 */
import { SHOWCASE } from './core'

export type BirdSpecies = 'frigatebird' | 'whiteTern'

export interface BirdPose {
  species: BirdSpecies
  x: number
  y: number
  z: number
  /** 進む向き（rad、+Y まわり。0 は −Z） */
  heading: number
  /** 傾き（rad） */
  bank: number
  /** 羽ばたきの位相（rad、CPU で求めて渡す） */
  flap: number
}

export const BIRD_COUNT = { frigatebird: 3, whiteTern: 5 } as const

/** A1 のスタブ: グンカンドリ 3 羽が島の上を半径 45 m・高さ 60 m で回り、シロアジサシ 5 羽が礁嶺の上を回る */
export function birdPositions(tAbs: number, out: BirdPose[]): number {
  let n = 0
  const put = (species: BirdSpecies, x: number, y: number, z: number, heading: number, bank: number, flap: number) => {
    const p = out[n] ?? (out[n] = { species, x: 0, y: 0, z: 0, heading: 0, bank: 0, flap: 0 })
    p.species = species
    p.x = x
    p.y = y
    p.z = z
    p.heading = heading
    p.bank = bank
    p.flap = flap
    n++
  }
  for (let i = 0; i < BIRD_COUNT.frigatebird; i++) {
    const a = ((tAbs * 9) / 45 + (i * 2 * Math.PI) / 3) % (2 * Math.PI)
    put('frigatebird', SHOWCASE.frigateCenter.x + 45 * Math.cos(a), 50 + 10 * i, SHOWCASE.frigateCenter.z + 45 * Math.sin(a), -a, 0.18, 0)
  }
  for (let i = 0; i < BIRD_COUNT.whiteTern; i++) {
    const a = ((tAbs * 5) / 20 + (i * 2 * Math.PI) / 5) % (2 * Math.PI)
    const flap = (tAbs * 3.7 * 2 * Math.PI + i) % (2 * Math.PI)
    put('whiteTern', SHOWCASE.ternReef.x + 20 * Math.cos(a), SHOWCASE.ternReef.y, SHOWCASE.ternReef.z + 20 * Math.sin(a), -a, 0.1, flap)
  }
  return n
}

/** グンカンドリが V11 に 1 羽以上写る時刻。H が確かめて書き直す */
export const SHOWCASE_T_V11: number = 1000
