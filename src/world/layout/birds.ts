/**
 * 鳥の位置（Spec §5.H）。どの端末でも同じ位置になるよう、サーバー時刻 tAbs（秒）だけの関数で動かす。
 * I の音もこれを使う。
 *
 * birdPositions(tAbs, out): out[i] に i 番目の鳥の位置と向きを書き、書いた数を返す。
 * 並びはグンカンドリ（3）→ シロアジサシ（5）。シロアジサシの最初の 3 羽は林の上、残りは礁嶺の上。
 *
 * - グンカンドリ: 高さ 40〜80 m。上昇気流の中心が風下へ流れては戻り（sin² の往復）、半径 45 ± 15 m で約 9 m/s の旋回。
 *   向きと傾き（atan(v²/(g r))）は位置の差分から求める。約 15〜40 s ごとに 2 回だけゆっくり羽ばたく。
 * - シロアジサシ: 高さ 6〜20 m、3.7 Hz で羽ばたく。角速度を ω(1 + 0.95 cos) にして、ときどき空中で止まる。
 */
import { WIND_DIR } from '../constants'
import { vnoise2 } from '../noise'
import { SHOWCASE } from './core'

export type BirdSpecies = 'frigatebird' | 'whiteTern'

export interface BirdPose {
  species: BirdSpecies
  x: number
  y: number
  z: number
  /** 進む向き（rad、+Y まわり。0 は −Z） */
  heading: number
  /** 傾き（rad、正は左へ旋回するときの左翼が下がる向き） */
  bank: number
  /** 羽ばたきの位相（rad、0..2π） */
  flap: number
  /** いまの翼の角度（rad、正は翼が上がる向き）。羽ばたきと滑空の両方を含む */
  wing: number
}

export const BIRD_COUNT = { frigatebird: 3, whiteTern: 5 } as const

const TAU = Math.PI * 2
const G = 9.81

function wrap(v: number, p: number): number {
  const r = v % p
  return r < 0 ? r + p : r
}

/** グンカンドリ i の位置（世界、m） */
function frigatePos(i: number, t: number, out: number[]): void {
  const dir = i % 2 === 0 ? 1 : -1
  // 上昇気流の中心: 島の上から風下へ 0〜35 m 流れて戻る（周期 170〜230 s）+ ゆっくりした揺らぎ
  const P = 170 + 30 * i
  const s = Math.sin((Math.PI * t) / P + i * 1.3)
  const drift = 35 * s * s
  const cx = SHOWCASE.frigateCenter.x + WIND_DIR[0] * drift + 18 * (vnoise2(t / 90 + 7 * i, 3.1) * 2 - 1)
  const cz = SHOWCASE.frigateCenter.z + WIND_DIR[1] * drift + 14 * (vnoise2(t / 110 + 3 * i, 9.7) * 2 - 1) - 8
  const R = 45 + 15 * (vnoise2(t / 40 + 13.7 * i, 1.3) * 2 - 1)
  const w = 9 / 45
  const a = dir * (w * t + i * 2.1)
  out[0] = cx + R * Math.cos(a)
  out[1] = 52 + 10 * Math.sin(t / 53 + i * 1.9) + 4 * Math.sin(t / 17.3 + i * 0.7)
  out[2] = cz + R * Math.sin(a)
}

/** シロアジサシ i の位置 */
function ternPos(i: number, t: number, out: number[]): void {
  const reef = i >= 3
  const c = reef ? { x: SHOWCASE.ternReef.x + (i - 3) * 30 - 15, z: SHOWCASE.ternReef.z } : { x: -2 + (i - 1) * 10, z: -12 + (i % 2) * 6 }
  const R0 = reef ? 22 : 15
  const R = R0 + 5 * Math.sin(t / 23 + i * 1.1)
  // 角速度は一定（t に掛ける係数を時間で変えると、t が大きいときに速さが跳ぶ）
  const w = 5.5 / R0
  const w2 = TAU / (11 + 2.3 * i)
  const beta = (0.95 * w) / w2
  const dir = i % 2 === 0 ? -1 : 1
  const a = dir * (w * t + beta * Math.sin(w2 * t + i) + i * 1.7)
  out[0] = c.x + R * Math.cos(a) + 4 * Math.sin(t / 31 + i)
  out[1] = (reef ? SHOWCASE.ternReef.y : 13) + 5 * Math.sin(t / 19 + i * 1.7)
  out[2] = c.z + R * Math.sin(a) + 4 * Math.cos(t / 37 + i)
}

const pa = [0, 0, 0]
const pb = [0, 0, 0]
const pc = [0, 0, 0]

function poseFrom(
  fn: (i: number, t: number, o: number[]) => void,
  i: number,
  t: number,
  p: BirdPose,
): void {
  const h = 0.25
  fn(i, t - h, pa)
  fn(i, t, pb)
  fn(i, t + h, pc)
  const vx = (pc[0] - pa[0]) / (2 * h)
  const vz = (pc[2] - pa[2]) / (2 * h)
  const v2 = vx * vx + vz * vz
  const h0 = Math.atan2(-(pb[0] - pa[0]), -(pb[2] - pa[2]))
  const h1 = Math.atan2(-(pc[0] - pb[0]), -(pc[2] - pb[2]))
  let dh = h1 - h0
  if (dh > Math.PI) dh -= TAU
  if (dh < -Math.PI) dh += TAU
  const turnRate = dh / h
  p.x = pb[0]
  p.y = pb[1]
  p.z = pb[2]
  p.heading = Math.atan2(-vx, -vz)
  // 傾き: tan φ = v·ω / g（v² / (g r) と同じ）。止まりかけでは 0 へ
  const maxBank = p.species === 'frigatebird' ? 0.6 : 0.5
  p.bank = Math.max(-maxBank, Math.min(maxBank, Math.atan((Math.sqrt(v2) * turnRate) / G)))
}

/** グンカンドリ 3 羽 → シロアジサシ 5 羽の位置と向きを out に書き、書いた数を返す */
export function birdPositions(tAbs: number, out: BirdPose[]): number {
  let n = 0
  const slot = (species: BirdSpecies): BirdPose => {
    const p = out[n] ?? (out[n] = { species, x: 0, y: 0, z: 0, heading: 0, bank: 0, flap: 0, wing: 0 })
    p.species = species
    n++
    return p
  }
  for (let i = 0; i < BIRD_COUNT.frigatebird; i++) {
    const p = slot('frigatebird')
    poseFrom(frigatePos, i, tAbs, p)
    // 15〜40 s ごとに 2 回だけゆっくり羽ばたく（1 回 1.3 s）
    const period = 19 + 7.3 * i
    const local = wrap(tAbs + i * 5.7, period)
    const flapping = local < 2.6
    p.flap = flapping ? wrap((TAU * local) / 1.3, TAU) : 0
    p.wing = flapping ? 0.42 * Math.sin(p.flap) : -0.04 + 0.03 * Math.sin(tAbs * 0.7 + i)
  }
  for (let i = 0; i < BIRD_COUNT.whiteTern; i++) {
    const p = slot('whiteTern')
    poseFrom(ternPos, i, tAbs, p)
    const f = 3.6 + 0.15 * i
    // (2π f t) mod 2π を倍精度で（t が大きくても位相が崩れない）
    p.flap = TAU * wrap(f * wrap(tAbs, 1000) + i * 0.37, 1)
    p.wing = 0.1 + 0.62 * Math.sin(p.flap)
  }
  return n
}

/** V11 の視点（スポーンの目の高さから (10, 40, −40) を見る、縦の画角 70°）にグンカンドリが入る最初の時刻（t ≥ 1000） */
function findShowcaseT(): number {
  const cam = [1.0, 1.05 + 1.44, -20.2]
  const look = [10 - cam[0], 40 - cam[1], -40 - cam[2]]
  const ll = Math.hypot(look[0], look[1], look[2])
  const tmp = [0, 0, 0]
  for (let t = 1000; t < 2000; t += 0.5) {
    for (let i = 0; i < BIRD_COUNT.frigatebird; i++) {
      frigatePos(i, t, tmp)
      const d = [tmp[0] - cam[0], tmp[1] - cam[1], tmp[2] - cam[2]]
      const dl = Math.hypot(d[0], d[1], d[2])
      const c = (d[0] * look[0] + d[1] * look[1] + d[2] * look[2]) / (dl * ll)
      // 画面の中ほど（中心から 22° 以内）で、近い（90 m 以内）
      if (c > Math.cos((22 * Math.PI) / 180) && dl < 90) return t
    }
  }
  return 1000
}

/** グンカンドリが V11 に 1 羽以上写る時刻 */
export const SHOWCASE_T_V11: number = findShowcaseT()
