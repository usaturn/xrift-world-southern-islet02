/**
 * 鳥の形（Spec §5.H）。ローカル座標で前が −Z、右が +X、上が +Y。1 羽 約 100〜150 三角形。
 *
 * - オオグンカンドリ: 黒、翼幅 2.2 m、手首で折れた細長い翼（M 字）、長く深い二股の尾、長い灰色の嘴。
 * - シロアジサシ: 真っ白、翼幅 0.8 m、尖った翼、短い二股の尾、黒い嘴。
 * 翼は x の正の側を作って鏡に写す。翼の断面の頂点は y を少し持ち上げ、羽ばたきは頂点シェーダー（index.tsx）。
 */
import { Vector3 } from 'three'
import { GeoBuilder, hexToSrgb } from '../Vegetation/builder'

export interface BirdShape {
  key: string
  /** 翼の前縁・後縁（x, 前縁の z, 後縁の z, y） */
  wing: ReadonlyArray<readonly [number, number, number, number]>
  /** 胴の輪（z, 半径） */
  body: ReadonlyArray<readonly [number, number]>
  /** 嘴の先の z と付け根の z */
  bill: readonly [number, number]
  /** 尾: 付け根の z、先の z、先の x、付け根の半幅 */
  tail: readonly [number, number, number, number]
  color: string
  wingColor: string
  billColor: string
  /** 羽ばたきで曲げ始める |x| と全部回る |x| */
  flapX0: number
  flapX1: number
}

export const FRIGATE: BirdShape = {
  key: 'frigatebird',
  wing: [
    [0.06, -0.13, 0.15, 0.03],
    [0.3, -0.19, 0.11, 0.06],
    [0.52, -0.23, 0.05, 0.07],
    [0.8, -0.06, 0.15, 0.02],
    [1.1, 0.2, 0.25, -0.03],
  ],
  body: [
    [-0.42, 0.028],
    [-0.32, 0.05],
    [-0.16, 0.082],
    [0.04, 0.074],
    [0.2, 0.045],
    [0.3, 0.022],
  ],
  bill: [-0.6, -0.41],
  tail: [0.26, 0.8, 0.16, 0.05],
  color: '#141313',
  wingColor: '#1b1918',
  billColor: '#707070',
  flapX0: 0.04,
  flapX1: 0.5,
}

export const TERN: BirdShape = {
  key: 'whiteTern',
  wing: [
    [0.025, -0.045, 0.05, 0.01],
    [0.12, -0.06, 0.04, 0.02],
    [0.22, -0.06, 0.02, 0.02],
    [0.32, -0.02, 0.04, 0.01],
    [0.4, 0.05, 0.06, 0.0],
  ],
  body: [
    [-0.13, 0.012],
    [-0.1, 0.022],
    [-0.05, 0.03],
    [0.03, 0.027],
    [0.08, 0.016],
    [0.11, 0.008],
  ],
  bill: [-0.17, -0.125],
  tail: [0.09, 0.17, 0.035, 0.018],
  color: '#f7f7f4',
  wingColor: '#ffffff',
  billColor: '#1d1d22',
  flapX0: 0.02,
  flapX1: 0.2,
}

export function buildBird(s: BirdShape): GeoBuilder {
  const b = new GeoBuilder()
  const body = hexToSrgb(s.color)
  const wingC = hexToSrgb(s.wingColor)
  const billC = hexToSrgb(s.billColor)
  const none: [number, number, number] = [0, 0, 0]
  // 胴
  b.tube(
    s.body.map(([z]) => new Vector3(0, 0, z)),
    s.body.map(([, r]) => r),
    6,
    body,
    body,
    () => 0,
  )
  // 嘴
  b.tube([new Vector3(0, -0.005, s.bill[1]), new Vector3(0, -0.01, s.bill[0])], [s.body[0][1] * 0.6, 0.002], 4, billC, billC, () => 0)
  // 翼（右と左）
  const up = new Vector3(0, 1, 0)
  for (const sgn of [1, -1]) {
    const ids: number[] = []
    for (const [x, zl, zt, y] of s.wing) {
      ids.push(b.vert(new Vector3(sgn * x, y + 0.004, zl), up, wingC, none))
      ids.push(b.vert(new Vector3(sgn * x, y, zt), up, wingC, none))
    }
    for (let i = 0; i < s.wing.length - 1; i++) {
      const a = ids[2 * i]
      const c = ids[2 * i + 1]
      const d = ids[2 * i + 2]
      const e = ids[2 * i + 3]
      if (sgn > 0) b.quad(a, c, e, d)
      else b.quad(a, d, e, c)
    }
  }
  // 尾（二股）
  const [z0, z1, xt, hw] = s.tail
  for (const sgn of [1, -1]) {
    const a = b.vert(new Vector3(0, 0, z0), up, body, none)
    const c = b.vert(new Vector3(sgn * hw, 0, z0 + 0.03), up, body, none)
    const tip = b.vert(new Vector3(sgn * xt, 0.005, z1), up, body, none)
    const inner = b.vert(new Vector3(sgn * xt * 0.75, 0.005, z1 - (z1 - z0) * 0.12), up, body, none)
    b.quad(a, c, tip, inner)
  }
  return b
}
