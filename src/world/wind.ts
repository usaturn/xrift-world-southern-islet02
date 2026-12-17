/**
 * 風と突風（Spec §4.5）。GLSL の islGust（`glsl/wind.glsl.ts`）と同じ式。
 * 植物（E・H）、流れる砂（D）、音（I）が同じ突風を使う。
 */
import { WIND_DIR, WIND_STRENGTH } from './constants'
import { vnoise2 } from './noise'

/** 突風の場が風下へ流れる速さ（m/s） */
const GUST_SPEED = 5.0
/** 突風の場の空間の縮尺（1/m） */
const GUST_SCALE = 0.045
/**
 * 移流の量を折り返す周期。値ノイズは周期 256 だが、2 つ目のオクターブは座標を 2.3 倍するので、
 * 256 で折り返すと 2 つ目のオクターブが跳ぶ。2560·2.3 = 5888 = 23·256 なので 2560 なら両方とも継ぎ目が出ない。
 */
export const GUST_WRAP = 2560

/** 突風の場の移流（uWindOffset）。mod GUST_WRAP を倍精度で */
export function windOffset(tAbs: number): [number, number] {
  const s = GUST_SPEED * GUST_SCALE * tAbs
  const ox = (WIND_DIR[0] * s) % GUST_WRAP
  const oz = (WIND_DIR[1] * s) % GUST_WRAP
  return [ox < 0 ? ox + GUST_WRAP : ox, oz < 0 ? oz + GUST_WRAP : oz]
}

/** 突風の強さ 0.35〜1.45（WIND_STRENGTH 0.5 のとき）。GLSL の islGust と同じ式 */
export function gust(x: number, z: number, tAbs: number): number {
  const [ox, oz] = windOffset(tAbs)
  const gx = x * GUST_SCALE - ox
  const gz = z * GUST_SCALE - oz
  const g = vnoise2(gx, gz) * 0.65 + vnoise2(gx * 2.3 + 7.1, gz * 2.3 + 7.1) * 0.35
  return (WIND_STRENGTH * (0.35 + 1.1 * g * g)) / 0.5
}
