/**
 * 決定的な乱数（Spec §4.6）。乱数は `stream(SEED, '<パッケージ>/<用途>')` だけから取る。
 * `Math.random` は音のノイズ生成以外で使わない。
 */

/** 0 以上 1 未満の一様乱数を返す関数 */
export type Rng = () => number

/** mulberry32（32 bit の状態を持つ高速な PRNG） */
export function mulberry32(seed: number): Rng {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** 文字列の 32 bit ハッシュ（FNV-1a に murmur3 の最後の混ぜ合わせを足したもの） */
export function hash32(str: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  h ^= h >>> 16
  h = Math.imul(h, 0x85ebca6b)
  h ^= h >>> 13
  h = Math.imul(h, 0xc2b2ae35)
  h ^= h >>> 16
  return h >>> 0
}

/** 名前付きの乱数の流れ。同じ (seed, name) からは常に同じ列が出る */
export function stream(seed: number, name: string): Rng {
  return mulberry32((seed ^ hash32(name)) >>> 0)
}

/** [a, b) の一様乱数 */
export function randRange(r: Rng, a: number, b: number): number {
  return a + (b - a) * r()
}

/** [a, b] の整数 */
export function randInt(r: Rng, a: number, b: number): number {
  return a + Math.floor(r() * (b - a + 1))
}

/** 標準正規分布（Box–Muller） */
export function randGauss(r: Rng): number {
  const u = Math.max(1e-12, r())
  const v = r()
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)
}

/** 配列から 1 つ選ぶ */
export function pick<T>(r: Rng, items: readonly T[]): T {
  return items[Math.min(items.length - 1, Math.floor(r() * items.length))]
}
