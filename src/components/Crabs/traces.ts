/**
 * 砂の上の痕跡と巣穴（Spec §5.F）。
 *
 * 図版: 1024 × 512 の RGBA8（jobs で作る）。R・G = 凹凸の法線（接空間の x・y）、B = 暗さ（掛ける値）、A = 効き。
 *   行は下から（row 0 = v 0）。
 *   - スナガニの足跡の帯（横走りの脚先の小さな穴が横に 4 つ並ぶ列。幅 7 cm、20 cm で繰り返す）
 *   - ヤドカリの引きずり跡（殻の溝と 2 列の脚の点。幅 3〜5 cm、20 cm で繰り返す）
 *   - 巣穴 2 種（半径 2〜2.5 cm の暗い穴、縁、掘り出した砂の三日月と湿った砂の粒。新しい・古い）
 *   - 風で丸くなった古い人の足跡 2 種（28 cm）
 *   - 鳥の 3 本指の足跡 2 種（4 cm。新しい・少し崩れた）
 * 形: 地面の形（meshHeightAt + 3 mm、頂点ごと）に沿わせた 1 つのメッシュ（道は 3.5〜4 cm ごとの帯、判は格子）。
 *   乗算（0.55〜1.0 は法線と太陽の向きの内積から）、renderOrder −2、polygonOffset。
 */
import {
  BufferGeometry,
  ClampToEdgeWrapping,
  DataTexture,
  Float32BufferAttribute,
  LinearFilter,
  LinearMipmapLinearFilter,
  NoColorSpace,
  RGBAFormat,
  UnsignedByteType,
  Vector3,
} from 'three'
import { SEED } from '../../world/constants'
import type { IslandField } from '../../world/islandField'
import type { FaunaPlan, TracePath, TraceStamp } from '../../world/layout/fauna'
import { randRange, stream, type Rng } from '../../world/rng'

const AW = 1024
const AH = 512

interface Tile {
  x: number
  y: number
  w: number
  h: number
  /** 1 画素の大きさ（m）: u・v */
  mu: number
  mv: number
  /** u の向きに繰り返す */
  wrapU: boolean
}

const TRACK_W = 0.07
const TRACK_L = 0.2

export const TILES: Record<'ghost' | 'hermit' | 'burrow0' | 'burrow1' | 'foot0' | 'foot1' | 'bird0' | 'bird1', Tile> = {
  ghost: { x: 0, y: 0, w: 512, h: 128, mu: TRACK_L / 512, mv: TRACK_W / 128, wrapU: true },
  hermit: { x: 0, y: 128, w: 512, h: 128, mu: TRACK_L / 512, mv: 0.05 / 128, wrapU: true },
  burrow0: { x: 512, y: 0, w: 256, h: 256, mu: 0.3 / 256, mv: 0.3 / 256, wrapU: false },
  burrow1: { x: 768, y: 0, w: 256, h: 256, mu: 0.3 / 256, mv: 0.3 / 256, wrapU: false },
  foot0: { x: 0, y: 256, w: 256, h: 128, mu: 0.322 / 256, mv: 0.161 / 128, wrapU: false },
  foot1: { x: 256, y: 256, w: 256, h: 128, mu: 0.322 / 256, mv: 0.161 / 128, wrapU: false },
  bird0: { x: 512, y: 256, w: 128, h: 128, mu: 0.06 / 128, mv: 0.06 / 128, wrapU: false },
  bird1: { x: 640, y: 256, w: 128, h: 128, mu: 0.06 / 128, mv: 0.06 / 128, wrapU: false },
}

/** 図版の中の範囲（u0, v0, du, dv）。半画素内側 */
function rect(t: Tile): [number, number, number, number] {
  return [(t.x + 0.5) / AW, (t.y + 0.5) / AH, (t.w - 1) / AW, (t.h - 1) / AH]
}

// ---------------------------------------------------------------- 図版

class TileBuf {
  readonly h: Float32Array
  readonly d: Float32Array
  readonly a: Float32Array
  constructor(readonly t: Tile) {
    this.h = new Float32Array(t.w * t.h)
    this.d = new Float32Array(t.w * t.h).fill(1)
    this.a = new Float32Array(t.w * t.h).fill(1)
  }

  /** 楕円の穴（中心 u, v は m、半径 ru・rv、深さ depth、角度 ang）。縁を少し盛る */
  pit(cu: number, cv: number, ru: number, rv: number, depth: number, ang = 0, rim = 0.25, dark = 1): void {
    const t = this.t
    const R = Math.max(ru, rv) * 1.8
    const i0 = Math.floor((cu - R) / t.mu)
    const i1 = Math.ceil((cu + R) / t.mu)
    const j0 = Math.max(0, Math.floor((cv - R) / t.mv))
    const j1 = Math.min(t.h - 1, Math.ceil((cv + R) / t.mv))
    const ca = Math.cos(ang)
    const sa = Math.sin(ang)
    for (let j = j0; j <= j1; j++) {
      for (let ii = i0; ii <= i1; ii++) {
        let i = ii
        if (t.wrapU) i = ((ii % t.w) + t.w) % t.w
        else if (i < 0 || i >= t.w) continue
        const du = (ii + 0.5) * t.mu - cu
        const dv = (j + 0.5) * t.mv - cv
        const lu = (du * ca + dv * sa) / ru
        const lv = (-du * sa + dv * ca) / rv
        const q = lu * lu + lv * lv
        const k = j * t.w + i
        if (q < 1) {
          const f = 1 - q
          this.h[k] -= depth * f * f
          if (dark < 1) this.d[k] = Math.min(this.d[k], 1 - (1 - dark) * f)
        } else if (q < 3.2) {
          const r = Math.sqrt(q)
          this.h[k] += depth * rim * Math.exp(-((r - 1.25) ** 2) / 0.08)
        }
      }
    }
  }

  /** 盛り上がり（ガウス）。暗さ dark（湿った砂） */
  bump(cu: number, cv: number, r: number, height: number, dark = 1): void {
    const t = this.t
    const R = r * 2.5
    const i0 = Math.max(0, Math.floor((cu - R) / t.mu))
    const i1 = Math.min(t.w - 1, Math.ceil((cu + R) / t.mu))
    const j0 = Math.max(0, Math.floor((cv - R) / t.mv))
    const j1 = Math.min(t.h - 1, Math.ceil((cv + R) / t.mv))
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const du = (i + 0.5) * t.mu - cu
        const dv = (j + 0.5) * t.mv - cv
        const q = (du * du + dv * dv) / (r * r)
        if (q > 6) continue
        const f = Math.exp(-q)
        const k = j * t.w + i
        this.h[k] += height * f
        if (dark < 1) this.d[k] = Math.min(this.d[k], 1 - (1 - dark) * Math.min(1, f * 1.6))
      }
    }
  }

  /** 端で効きを 0 へ */
  fadeEdges(px: number, uToo: boolean): void {
    const t = this.t
    for (let j = 0; j < t.h; j++) {
      const fv = Math.min(1, Math.min(j, t.h - 1 - j) / px)
      for (let i = 0; i < t.w; i++) {
        const fu = uToo ? Math.min(1, Math.min(i, t.w - 1 - i) / px) : 1
        const s = Math.max(0, Math.min(fv, fu))
        this.a[j * t.w + i] *= s * s * (3 - 2 * s)
      }
    }
  }
}

function* writeTile(buf: TileBuf, data: Uint8Array): Generator<void, void, void> {
  const t = buf.t
  for (let j = 0; j < t.h; j++) {
    for (let i = 0; i < t.w; i++) {
      const k = j * t.w + i
      const im = t.wrapU ? (i - 1 + t.w) % t.w : Math.max(0, i - 1)
      const ip = t.wrapU ? (i + 1) % t.w : Math.min(t.w - 1, i + 1)
      const jm = Math.max(0, j - 1)
      const jp = Math.min(t.h - 1, j + 1)
      const dhu = (buf.h[j * t.w + ip] - buf.h[j * t.w + im]) / ((ip - im || 1) * t.mu)
      const dhv = (buf.h[jp * t.w + i] - buf.h[jm * t.w + i]) / ((jp - jm || 1) * t.mv)
      let nx = -dhu
      let ny = -dhv
      const l = Math.hypot(nx, ny, 1)
      nx /= l
      ny /= l
      const o = ((t.y + j) * AW + t.x + i) * 4
      data[o] = Math.round((nx * 0.5 + 0.5) * 255)
      data[o + 1] = Math.round((ny * 0.5 + 0.5) * 255)
      data[o + 2] = Math.round(Math.max(0, Math.min(1, buf.d[k])) * 255)
      data[o + 3] = Math.round(Math.max(0, Math.min(1, buf.a[k])) * 255)
    }
    if (j % 32 === 31) yield
  }
}

/** スナガニの横走りの足跡: 立脚の 4 本の脚先が横（v）に並ぶ列が、歩幅の半分ごとに左右の帯に交互に付く */
function ghostTrack(r: Rng): TileBuf {
  const b = new TileBuf(TILES.ghost)
  const n = 3
  const stride = TRACK_L / n
  const legV = [0.032, 0.012, -0.012, -0.03]
  for (let c = 0; c < n * 2; c++) {
    const uc = c * stride * 0.5
    const lead = c % 2 === 0
    for (let s = -1; s <= 1; s += 2) {
      for (let li = 0; li < 4; li++) {
        // 交互の 4 脚: この半周期に地面を突く脚だけ
        const group = (li + (s > 0 ? 1 : 0)) % 2
        if ((group === 0) !== lead) continue
        const u = uc + s * randRange(r, 0.045, 0.06) + randRange(r, -0.004, 0.004)
        const v = TRACK_W / 2 + legV[li] * 0.95 + randRange(r, -0.003, 0.003)
        const ru = randRange(r, 0.0018, 0.0028)
        const rv = randRange(r, 0.0011, 0.0016)
        b.pit(u, v, ru, rv, randRange(r, 0.0006, 0.0011), randRange(r, -0.3, 0.3), 0.35)
        // 蹴り出した砂
        b.bump(u - s * ru * 1.6, v, ru * 0.9, 0.00018)
      }
    }
  }
  b.fadeEdges(10, false)
  return b
}

/** ヤドカリの引きずり跡: 真ん中の殻の溝（揺れる）と、両側の脚の点 2 列 */
function hermitTrail(r: Rng): TileBuf {
  const b = new TileBuf(TILES.hermit)
  const t = b.t
  const vc = 0.025
  for (let i = 0; i < t.w; i++) {
    const u = (i + 0.5) * t.mu
    const wob = 0.0015 * Math.sin((u / TRACK_L) * Math.PI * 2 * 7) + 0.0008 * Math.sin((u / TRACK_L) * Math.PI * 2 * 17)
    const dep = 0.0011 * (0.75 + 0.25 * Math.sin((u / TRACK_L) * Math.PI * 2 * 5 + 1))
    for (let j = 0; j < t.h; j++) {
      const v = (j + 0.5) * t.mv
      const x = (v - vc - wob) / 0.0058
      const k = j * t.w + i
      if (Math.abs(x) < 1) b.h[k] -= dep * (1 - x * x) ** 2
      // 溝の脇の盛り上がり
      b.h[k] += 0.00025 * Math.exp(-((Math.abs(x) - 1.25) ** 2) / 0.1)
    }
  }
  const step = TRACK_L / 14
  for (let c = 0; c < 14; c++) {
    for (let s = -1; s <= 1; s += 2) {
      for (let row = 0; row < 2; row++) {
        const u = c * step + (s > 0 ? step * 0.5 : 0) + row * 0.004 + randRange(r, -0.002, 0.002)
        const v = vc + s * (0.012 + row * 0.006) + randRange(r, -0.0015, 0.0015)
        b.pit(u, v, randRange(r, 0.0011, 0.0016), randRange(r, 0.0009, 0.0013), randRange(r, 0.0005, 0.0009), randRange(r, -0.5, 0.5), 0.3)
      }
    }
  }
  b.fadeEdges(14, false)
  return b
}

/** 巣穴: 中心の暗い穴、縁、+u の側の三日月の砂の山と粒（fresh = 湿った新しい粒） */
function burrow(r: Rng, tile: Tile, fresh: boolean): TileBuf {
  const b = new TileBuf(tile)
  const S = tile.w * tile.mu
  const cu = S / 2
  const cv = S / 2
  const rh = S / 13
  for (let j = 0; j < tile.h; j++) {
    for (let i = 0; i < tile.w; i++) {
      const du = (i + 0.5) * tile.mu - cu
      const dv = (j + 0.5) * tile.mv - cv
      const rr = Math.hypot(du, dv)
      const th = Math.atan2(dv, du)
      const k = j * tile.w + i
      // 穴: 壁が見える縁から暗く
      const wob = 1 + 0.05 * Math.sin(th * 2 + 1.3) + 0.025 * Math.sin(th * 3 + 0.4)
      const q = rr / (rh * wob)
      if (q < 1) {
        b.h[k] -= 0.012 * (1 - q * q)
        b.d[k] = 0.09 + 0.4 * Math.pow(q, 3)
      } else if (q < 1.25) {
        b.d[k] = Math.min(b.d[k], 0.5 + 0.5 * ((q - 1) / 0.25))
      }
      // 縁の盛り上がり
      b.h[k] += 0.0015 * Math.exp(-((q - 1.2) ** 2) / 0.03)
      // 三日月の山（+u の側、±80°）
      const ang = Math.cos(th)
      if (ang > -0.2) {
        const wAng = Math.pow(Math.max(0, (ang + 0.2) / 1.2), 1.3)
        const mound = (fresh ? 0.0045 : 0.0025) * wAng * Math.exp(-(((rr - 2.6 * rh) / (1.2 * rh)) ** 2))
        b.h[k] += mound
        if (fresh) b.d[k] = Math.min(b.d[k], 1 - 0.1 * wAng * Math.exp(-(((rr - 2.4 * rh) / (1.5 * rh)) ** 2)))
      }
      // 外へ効きを落とす
      const fo = 1 - Math.min(1, Math.max(0, (rr / (S / 2) - 0.78) / 0.2))
      b.a[k] = fo
    }
  }
  // 粒（砂の玉 3〜6 mm）
  const nP = fresh ? 70 : 25
  for (let p = 0; p < nP; p++) {
    const th = randRange(r, -1.4, 1.4) + (r() < 0.15 ? Math.PI : 0)
    const rr = rh * randRange(r, 1.5, fresh ? 5.2 : 4)
    const pr = randRange(r, 0.0015, 0.003)
    b.bump(cu + Math.cos(th) * rr, cv + Math.sin(th) * rr, pr, pr * 0.8, fresh ? randRange(r, 0.72, 0.86) : 0.95)
  }
  // 出入りの脚の跡
  for (let p = 0; p < (fresh ? 24 : 8); p++) {
    const th = randRange(r, -Math.PI, Math.PI)
    const rr = rh * randRange(r, 1.4, 3.5)
    b.pit(cu + Math.cos(th) * rr, cv + Math.sin(th) * rr, 0.0018, 0.0011, 0.0006, th, 0.3)
  }
  return b
}

/** 滑らかな最小（形をつなぐ。k は角の丸み） */
function smin(a: number, b: number, k: number): number {
  const h = Math.max(0, Math.min(1, 0.5 + (0.5 * (b - a)) / k))
  return b + (a - b) * h - k * h * (1 - h)
}

/** 2 次元の値ノイズ（図版の中だけ。格子の乱数は r から作った表） */
function makeNoise(r: Rng): (x: number, y: number) => number {
  const N = 64
  const tab = new Float32Array(N * N)
  for (let i = 0; i < tab.length; i++) tab[i] = r()
  return (x, y) => {
    const xi = Math.floor(x)
    const yi = Math.floor(y)
    const fx = x - xi
    const fy = y - yi
    const ux = fx * fx * (3 - 2 * fx)
    const uy = fy * fy * (3 - 2 * fy)
    const g = (i: number, j: number) => tab[(((j % N) + N) % N) * N + (((i % N) + N) % N)]
    const a0 = g(xi, yi) + (g(xi + 1, yi) - g(xi, yi)) * ux
    const a1 = g(xi, yi + 1) + (g(xi + 1, yi + 1) - g(xi, yi + 1)) * ux
    return a0 + (a1 - a0) * uy
  }
}

/**
 * 古い人の足跡（右足。+u がつま先、+v が内側）。かかと・外側の縁・母指球・指の付け根を滑らかにつないだ 1 つの窪み。
 * 風で縁が丸くなり（壁がなだらか）、指は前の縁の丸い張り出しにまとまる。蹴り出しで前の縁に砂が盛り上がる。
 */
function footprint(r: Rng, tile: Tile, variant: number): TileBuf {
  const b = new TileBuf(tile)
  const Lu = tile.w * tile.mu
  const Lv = tile.h * tile.mv
  const cu = Lu / 2
  const cv = Lv / 2
  const depth = variant === 0 ? 0.0045 : 0.0032
  const soft = variant === 0 ? 0.9 : 1.2
  const noise = makeNoise(r)
  const ell = (u: number, v: number, eu: number, ev: number, ru: number, rv: number) => Math.hypot((u - eu) / ru, (v - ev) / rv) - 1
  for (let j = 0; j < tile.h; j++) {
    for (let i = 0; i < tile.w; i++) {
      const u = (i + 0.5) * tile.mu - cu
      const v = (j + 0.5) * tile.mv - cv
      // 距離に近い量（外で正）。かかと・外側の縁（土踏まずは内側が浮く）・母指球・指
      const dHeel = ell(u, v, -0.09, -0.002, 0.042, 0.032)
      const dOut = ell(u, v, -0.018, -0.012, 0.075, 0.024)
      const dBall = ell(u, v, 0.045, 0.004, 0.045, 0.044)
      const dToe = ell(u, v, 0.092, 0.008, 0.034, 0.042)
      const d = smin(smin(smin(dHeel, dOut, 0.6), dBall, 0.6), dToe, 0.6)
      const k = j * tile.w + i
      // なだらかな壁（風で丸い）
      const s = Math.max(0, Math.min(1, (-d + 0.25) / soft))
      const bowl = s * s * (3 - 2 * s)
      // かかとと母指球が深い
      const deep = 1 + 0.3 * Math.exp(-((dHeel + 1) ** 2) * 1.5) + 0.2 * Math.exp(-((dBall + 1) ** 2) * 1.5)
      b.h[k] -= depth * bowl * deep
      // 周りの低い盛り上がり（前が高い）
      const front = 0.5 + 0.5 * Math.tanh((u - 0.06) / 0.03)
      b.h[k] += depth * (0.12 + 0.25 * front) * Math.exp(-((d - 0.45) ** 2) / 0.08)
      // 底の風で均された細かい凹凸
      b.h[k] += 0.00025 * (noise(u * 220, v * 220) - 0.5) * (0.4 + bowl)
    }
  }
  b.fadeEdges(10, true)
  return b
}

/** 鳥の 3 本指の足跡（+u が前）。中指 2.2 cm、外の指は ±60°、1.7 cm、爪の先の小さな穴 */
function birdPrint(r: Rng, tile: Tile, variant: number): TileBuf {
  const b = new TileBuf(tile)
  const L = tile.w * tile.mu
  const cu = L * 0.4
  const cv = L * 0.5
  const toes: Array<[number, number]> = [
    [0, 0.022],
    [1.05, 0.017],
    [-1.05, 0.017],
  ]
  const soft = variant === 0 ? 1 : 1.6
  // 指: 付け根から先へ細る溝（カプセルの距離）。先に爪の小さな穴
  const segs = toes.map(([ang, len]) => {
    const a = ang + randRange(r, -0.08, 0.08)
    return { a, len, ex: Math.cos(a) * len, ev: Math.sin(a) * len }
  })
  const t = b.t
  for (let j = 0; j < t.h; j++) {
    for (let i = 0; i < t.w; i++) {
      const pu = (i + 0.5) * t.mu - cu
      const pv = (j + 0.5) * t.mv - cv
      let best = 0
      for (const g of segs) {
        const l2 = g.ex * g.ex + g.ev * g.ev
        const tt = Math.max(0, Math.min(1, (pu * g.ex + pv * g.ev) / l2))
        const du = pu - g.ex * tt
        const dv = pv - g.ev * tt
        const w = (0.0014 - 0.0006 * tt) * soft
        const q = Math.hypot(du, dv) / w
        // 指の節のふくらみ（3 節）
        const knot = 1 + 0.12 * Math.cos(tt * Math.PI * 6)
        if (q < 1.6) best = Math.max(best, Math.max(0, 1 - (q * q) / 2.56) ** 2 * knot)
      }
      const k = j * t.w + i
      b.h[k] -= (0.0011 / soft) * best
    }
  }
  for (const g of segs) b.pit(cu + g.ex * 1.07, cv + g.ev * 1.07, 0.0008, 0.0006, 0.0007, g.a, 0.2)
  b.pit(cu, cv, 0.0028 * soft, 0.0025 * soft, 0.0008, 0, 0.3)
  b.fadeEdges(8, true)
  return b
}

export interface TraceAtlas {
  texture: DataTexture
}

function* buildAtlasGen(out: { tex: DataTexture | null }): Generator<void, void, void> {
  const data = new Uint8Array(AW * AH * 4)
  // 何も描かない所: 平ら、暗さ 1、効き 0
  for (let i = 0; i < AW * AH; i++) {
    data[i * 4] = 128
    data[i * 4 + 1] = 128
    data[i * 4 + 2] = 255
    data[i * 4 + 3] = 0
  }
  yield
  const r = stream(SEED, 'crabs/atlas')
  const tiles: Array<() => TileBuf> = [
    () => ghostTrack(r),
    () => hermitTrail(r),
    () => burrow(r, TILES.burrow0, true),
    () => burrow(r, TILES.burrow1, false),
    () => footprint(r, TILES.foot0, 0),
    () => footprint(r, TILES.foot1, 1),
    () => birdPrint(r, TILES.bird0, 0),
    () => birdPrint(r, TILES.bird1, 1),
  ]
  for (const make of tiles) {
    const buf = make()
    yield
    yield* writeTile(buf, data)
  }
  const tex = new DataTexture(data, AW, AH, RGBAFormat, UnsignedByteType)
  tex.colorSpace = NoColorSpace
  tex.wrapS = ClampToEdgeWrapping
  tex.wrapT = ClampToEdgeWrapping
  tex.magFilter = LinearFilter
  tex.minFilter = LinearMipmapLinearFilter
  tex.generateMipmaps = true
  tex.anisotropy = 4
  tex.flipY = false
  tex.needsUpdate = true
  tex.name = 'crabs/traceAtlas'
  out.tex = tex
}

export function buildAtlasJob(): { gen: Generator<void, void, void>; out: { tex: DataTexture | null } } {
  const out: { tex: DataTexture | null } = { tex: null }
  return { gen: buildAtlasGen(out), out }
}

// ---------------------------------------------------------------- 形（地面に沿わせる）

class DecalBuilder {
  pos: number[] = []
  nor: number[] = []
  tan: number[] = []
  rect: number[] = []
  tile: number[] = []
  str: number[] = []
  idx: number[] = []
  private n = new Vector3()

  constructor(private field: IslandField) {}

  vert(x: number, z: number, tx: number, tz: number, r: [number, number, number, number], u: number, v: number, s: number): number {
    const f = this.field
    f.meshNormalAt(x, z, this.n)
    this.pos.push(x, f.meshHeightAt(x, z) + 0.003, z)
    this.nor.push(this.n.x, this.n.y, this.n.z)
    this.tan.push(tx, 0, tz)
    this.rect.push(r[0], r[1], r[2], r[3])
    this.tile.push(u, v)
    this.str.push(s)
    return this.pos.length / 3 - 1
  }

  build(): BufferGeometry {
    const g = new BufferGeometry()
    g.setAttribute('position', new Float32BufferAttribute(this.pos, 3))
    g.setAttribute('normal', new Float32BufferAttribute(this.nor, 3))
    g.setAttribute('aTan', new Float32BufferAttribute(this.tan, 3))
    g.setAttribute('aRect', new Float32BufferAttribute(this.rect, 4))
    g.setAttribute('aTile', new Float32BufferAttribute(this.tile, 2))
    g.setAttribute('aStrength', new Float32BufferAttribute(this.str, 1))
    g.setIndex(this.idx)
    g.computeBoundingSphere()
    return g
  }
}

function addPath(b: DecalBuilder, p: TracePath): void {
  const tile = p.kind === 'ghostTrack' ? TILES.ghost : TILES.hermit
  const r = rect(tile)
  const width = p.kind === 'ghostTrack' ? TRACK_W : p.width
  // 3.5 cm ごとに打ち直す
  const pts = p.points
  const res: Array<[number, number]> = [pts[0]]
  let acc = 0
  const step = 0.035
  for (let i = 1; i < pts.length; i++) {
    const [x0, z0] = pts[i - 1]
    const [x1, z1] = pts[i]
    const seg = Math.hypot(x1 - x0, z1 - z0)
    let t = step - acc
    while (t <= seg) {
      res.push([x0 + ((x1 - x0) * t) / seg, z0 + ((z1 - z0) * t) / seg])
      t += step
    }
    acc = seg - (t - step)
  }
  if (res.length < 3) return
  const total = (res.length - 1) * step
  // 打つ点を間引く: 向きが 8° 変わるか 28 cm 進んだ所だけ（三角形の予算）。u は 3.5 cm の点の距離のまま
  const keep: number[] = [0]
  {
    let lastI = 0
    let lastA = Math.atan2(res[1][1] - res[0][1], res[1][0] - res[0][0])
    for (let i = 1; i < res.length - 1; i++) {
      const a = Math.atan2(res[i + 1][1] - res[i][1], res[i + 1][0] - res[i][0])
      let da = a - lastA
      while (da > Math.PI) da -= 2 * Math.PI
      while (da < -Math.PI) da += 2 * Math.PI
      if (Math.abs(da) > 0.14 || (i - lastI) * step >= 0.28 || i * step < 0.09 || total - i * step < 0.09) {
        keep.push(i)
        lastI = i
        lastA = a
      }
    }
    keep.push(res.length - 1)
  }
  let prevL = -1
  let prevR = -1
  for (const i of keep) {
    const a = res[Math.max(0, i - 1)]
    const c = res[Math.min(res.length - 1, i + 1)]
    let tx = c[0] - a[0]
    let tz = c[1] - a[1]
    const tl = Math.hypot(tx, tz) || 1
    tx /= tl
    tz /= tl
    // B = N × T（N ≈ 上）: (tz·1 − 0, 0, −tx)
    const bxv = tz
    const bzv = -tx
    const s = i * step
    const fade = Math.min(1, s / 0.08) * Math.min(1, (total - s) / 0.08)
    const str = p.strength * fade
    const [x, z] = res[i]
    const u = s / TRACK_L
    const L = b.vert(x - (bxv * width) / 2, z - (bzv * width) / 2, tx, tz, r, u, 0, str)
    const R = b.vert(x + (bxv * width) / 2, z + (bzv * width) / 2, tx, tz, r, u, 1, str)
    if (prevL >= 0) b.idx.push(prevL, prevR, R, prevL, R, L)
    prevL = L
    prevR = R
  }
}

function addStamp(b: DecalBuilder, s: TraceStamp): void {
  let tile: Tile
  let lu: number
  let lv: number
  let nu: number
  let nv: number
  if (s.kind === 'burrow') {
    tile = s.variant === 0 ? TILES.burrow0 : TILES.burrow1
    lu = s.size
    lv = s.size
    nu = 4
    nv = 4
  } else if (s.kind === 'footprint') {
    tile = s.variant === 0 ? TILES.foot0 : TILES.foot1
    lu = s.size * 1.15
    lv = s.size * 0.575
    nu = 3
    nv = 2
  } else {
    tile = s.variant === 0 ? TILES.bird0 : TILES.bird1
    lu = s.size * 1.5
    lv = s.size * 1.5
    nu = 2
    nv = 2
  }
  const r = rect(tile)
  const tx = Math.cos(s.yaw)
  const tz = Math.sin(s.yaw)
  const bxv = tz
  const bzv = -tx
  const base = b.pos.length / 3
  for (let j = 0; j < nv; j++) {
    for (let i = 0; i < nu; i++) {
      const u = i / (nu - 1)
      const v = j / (nv - 1)
      const ox = (u - 0.5) * lu
      const ov = (v - 0.5) * lv
      const x = s.x + tx * ox + bxv * ov
      const z = s.z + tz * ox + bzv * ov
      b.vert(x, z, tx, tz, r, u, s.flip < 0 ? 1 - v : v, s.strength)
    }
  }
  for (let j = 0; j < nv - 1; j++) {
    for (let i = 0; i < nu - 1; i++) {
      const a = base + j * nu + i
      b.idx.push(a, a + 1, a + nu + 1, a, a + nu + 1, a + nu)
    }
  }
}

export function buildTraceGeometry(field: IslandField, plan: FaunaPlan): BufferGeometry {
  const b = new DecalBuilder(field)
  for (const p of plan.paths) addPath(b, p)
  for (const s of plan.stamps) addStamp(b, s)
  return b.build()
}
