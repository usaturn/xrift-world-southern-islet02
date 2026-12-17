/**
 * 値ノイズ（Spec §4.3）。`glsl/noise.glsl.ts` の islHash2・islVnoise・islFbm と同じ演算をする。
 * ハッシュは格子の座標の下位 8 bit だけを使うので、どの関数も周期 256 で繰り返す。
 */

/** GLSL の islHash2 と同じ 32 bit ハッシュ（負の整数は & 255 で GLSL の uint 変換と同じビットになる） */
export function hash2u(x: number, y: number): number {
  let h = Math.imul((x & 255) ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(((y & 255) + 0x632be5ab) | 0, 0xc2b2ae35)
  h ^= h >>> 15
  h = Math.imul(h, 0x2c1b3c6d)
  h ^= h >>> 12
  h = Math.imul(h, 0x297a2d39)
  h ^= h >>> 15
  return h >>> 0
}

const INV_U32 = 1 / 4294967295

/**
 * hash2u(x, y)·INV_U32 の表（256 × 256）。ハッシュは格子の座標の下位 8 bit だけで決まるので、表は同じ値を返す
 * （島の高さ関数は 1 回に値ノイズを 5〜10 回引くので、ハッシュの計算を表の参照に置き換えて約 3 倍速くする）。
 */
const HASH_TAB: Float64Array = (() => {
  const t = new Float64Array(65536)
  for (let y = 0; y < 256; y++) for (let x = 0; x < 256; x++) t[(y << 8) | x] = hash2u(x, y) * INV_U32
  return t
})()

/** 値ノイズ（0..1）。GLSL の islVnoise と同じ */
export function vnoise2(x: number, y: number): number {
  const fx = Math.floor(x)
  const fy = Math.floor(y)
  let tx = x - fx
  let ty = y - fy
  tx = tx * tx * (3 - 2 * tx)
  ty = ty * ty * (3 - 2 * ty)
  const ix = fx & 255
  const iy = fy & 255
  const ix1 = (ix + 1) & 255
  const r0 = iy << 8
  const r1 = ((iy + 1) & 255) << 8
  const a = HASH_TAB[r0 | ix]
  const b = HASH_TAB[r0 | ix1]
  const c = HASH_TAB[r1 | ix]
  const d = HASH_TAB[r1 | ix1]
  const ab = a + (b - a) * tx
  const cd = c + (d - c) * tx
  return ab + (cd - ab) * ty
}

/** fbm（−1..1）。GLSL の islFbm と同じ（オクターブごとに 2.03 倍、+17.1、振幅 0.5 倍） */
export function fbm2(x: number, y: number, oct: number): number {
  let s = 0
  let a = 0.5
  let n = 0
  let px = x
  let py = y
  const o = Math.min(6, oct)
  for (let i = 0; i < o; i++) {
    s += a * (vnoise2(px, py) * 2 - 1)
    n += a
    px = px * 2.03 + 17.1
    py = py * 2.03 + 17.1
    a *= 0.5
  }
  return n > 0 ? s / n : 0
}

/** θ の関数に使うノイズ。θ = ±π で繋がる（fbm2(freq·cos θ, freq·sin θ, oct)） */
export function fbmRing(theta: number, freq: number, oct: number): number {
  return fbm2(freq * Math.cos(theta), freq * Math.sin(theta), oct)
}
