/**
 * 地形と岩の色・法線・ARM の配列テクスチャ（Spec §4.2・§5.A）。
 *
 * - 層は sand_dry・sand_wet・shells・coral・rock（ARRAY_LAYERS の順）。high は色・法線 1024²（tex/1k）・ARM 512²
 *   （tex/512）、low は 512²（tex/512）・256²（tex/256）。砂の ARM は ambientCG の `_arh`（AO・粗さ・高さ）。
 * - JPEG を three の ImageBitmapLoader（colorSpaceConversion 'none'、premultiplyAlpha 'none'）→ canvas の getImageData で
 *   読み（World の chunk に fetch を書くと xrift check が no-network-without-permission で REJECT する）、1 つの Uint8Array（幅 × 高さ × 4 × 5 層）に詰める。copyTextureToTexture の配列への写しは使わない。
 *   行は下から詰める（v = 0 が画像の下。three の flipY = true の Texture と同じ向き。nor_gl の緑 = +v = 画像の上）。
 * - 読み込みは jobs で 1 枚ずつ（デコードは非同期、getImageData と詰め替えをキューで区切る）。
 * - 最初は 1×1×5（層ごとの ASSET_STATS の平均色・平らな法線・AO 1 / 粗さの平均 / 金属 0）。最初の 1 枚が届いたら
 *   画像を全体の大きさに替え（まだ届いていない層は平均色で埋める）、mipmap・LinearMipmapLinear・異方性
 *   （high 8 / low 4）にする。この設定の変更で three が新しい WebGL のテクスチャを作り、全体を確保して送る。
 *   以後の層は addLayerUpdate でその層だけを送る（全体の送信が済むまでは足さない。texture.onUpdate で確かめる）。
 * - 返すオブジェクトとテクスチャは同じ参照のまま（材質の uniform に入れたままでよい）。
 * - mean: 層ごとの色の平均（線形 RGB、ASSET_STATS）。D と G が目標の反射率に正規化するのに使う。
 * - 寿命（Spec §4.6）: useMaterialArrays を使う部品の数を数え、0 になったら（StrictMode の付け直しで消さないよう
 *   次のタスクで数え直してから）3 枚の GPU のテクスチャを dispose し、CPU の画素も 1×1 の仮の値へ戻す
 *   （high で GPU 約 45 MB・CPU 同じ量。ポータルで別のワールドへ移った後に残さない）。読み込みの途中なら、世代の番号で
 *   古い読み込みを打ち切る。次に使われたら、同じテクスチャの参照のまま読み込み直す。
 */
import { useThree } from '@react-three/fiber'
import { useEffect } from 'react'
import {
  Cache,
  DataArrayTexture,
  ImageBitmapLoader,
  LinearFilter,
  LinearMipmapLinearFilter,
  NoColorSpace,
  RepeatWrapping,
  RGBAFormat,
  SRGBColorSpace,
  UnsignedByteType,
  Vector3,
  type WebGLRenderer,
} from 'three'
import { useAssetUrl } from './assets'
import { ASSET_STATS } from './assetStats'
import { reportOnce } from './debug'
import { enqueue } from './jobs'
import { getQualityTier, type QualityTier } from './quality'

export type ArrayLayer = 'sand_dry' | 'sand_wet' | 'shells' | 'coral' | 'rock'

export const ARRAY_LAYERS: readonly ArrayLayer[] = ['sand_dry', 'sand_wet', 'shells', 'coral', 'rock']

const LAYER: Record<ArrayLayer, number> = { sand_dry: 0, sand_wet: 1, shells: 2, coral: 3, rock: 4 }

type Kind = 'color' | 'normal' | 'arm'

export interface MaterialArrays {
  color: DataArrayTexture
  normal: DataArrayTexture
  arm: DataArrayTexture
  layer: Record<ArrayLayer, number>
  /** 層ごとの色の平均（線形 RGB）。uniform の値にそのまま使える（同じ参照） */
  mean: { value: Vector3[] }
  /** 読み込みの進み（届いた枚数 / 15） */
  readonly progress: { loaded: number; total: number; failed: number }
}

function linearToSrgb8(v: number): number {
  const s = v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055
  return Math.max(0, Math.min(255, Math.round(s * 255)))
}

/** 層の仮の値（RGBA8） */
function placeholder(kind: Kind, l: ArrayLayer): [number, number, number, number] {
  const st = ASSET_STATS[l]
  if (kind === 'color') return [linearToSrgb8(st.meanLinear[0]), linearToSrgb8(st.meanLinear[1]), linearToSrgb8(st.meanLinear[2]), 255]
  if (kind === 'normal') return [128, 128, 255, 255]
  return [Math.round(st.aoMean * 255), Math.round(st.roughMean * 255), 0, 255]
}

function makeArray(kind: Kind): DataArrayTexture {
  const data = new Uint8Array(4 * ARRAY_LAYERS.length)
  ARRAY_LAYERS.forEach((l, i) => data.set(placeholder(kind, l), i * 4))
  const t = new DataArrayTexture(data, 1, 1, ARRAY_LAYERS.length)
  t.name = `arrays/${kind}`
  t.format = RGBAFormat
  t.type = UnsignedByteType
  t.colorSpace = kind === 'color' ? SRGBColorSpace : NoColorSpace
  t.wrapS = RepeatWrapping
  t.wrapT = RepeatWrapping
  t.magFilter = LinearFilter
  t.minFilter = LinearFilter
  t.generateMipmaps = false
  t.unpackAlignment = 4
  t.needsUpdate = true
  return t
}

interface Slot {
  tex: DataArrayTexture
  size: number
  /** 全体の大きさの画像に替えたか */
  full: boolean
  /** 全体の送信がまだ済んでいない */
  fullPending: boolean
}

let arrays: MaterialArrays | null = null
const slots: Partial<Record<Kind, Slot>> = {}
let loading: QualityTier | null = null
/** 読み込みの世代（release で増やす。古い loadAll は次の await の後で止まる） */
let generation = 0
/** useMaterialArrays を使っている部品の数 */
let users = 0
let releaseTimer: ReturnType<typeof setTimeout> | null = null

function getArrays(): MaterialArrays {
  if (!arrays) {
    const color = makeArray('color')
    const normal = makeArray('normal')
    const arm = makeArray('arm')
    slots.color = { tex: color, size: 1, full: false, fullPending: false }
    slots.normal = { tex: normal, size: 1, full: false, fullPending: false }
    slots.arm = { tex: arm, size: 1, full: false, fullPending: false }
    arrays = {
      color,
      normal,
      arm,
      layer: LAYER,
      mean: { value: ARRAY_LAYERS.map((l) => new Vector3(...ASSET_STATS[l].meanLinear)) },
      progress: { loaded: 0, total: ARRAY_LAYERS.length * 3, failed: 0 },
    }
  }
  return arrays
}

function fileOf(kind: Kind, l: ArrayLayer, tier: QualityTier): { path: string; size: number } {
  if (kind === 'arm') {
    const dir = tier === 'high' ? 'tex/512' : 'tex/256'
    const suffix = l.startsWith('sand') ? 'arh' : 'arm'
    return { path: `${dir}/${l}_${suffix}.jpg`, size: tier === 'high' ? 512 : 256 }
  }
  const dir = tier === 'high' ? 'tex/1k' : 'tex/512'
  return { path: `${dir}/${l}_${kind}.jpg`, size: tier === 'high' ? 1024 : 512 }
}

/** 層 li に画素（上から下の行の順の RGBA）を下から詰める。行の範囲 [r0, r1) */
function copyRows(dst: Uint8Array, li: number, size: number, src: Uint8ClampedArray, r0: number, r1: number): void {
  const row = size * 4
  const base = li * size * row
  for (let r = r0; r < r1; r++) {
    const from = r * row
    dst.set(src.subarray(from, from + row), base + (size - 1 - r) * row)
  }
}

/** 全体の大きさの画像に替える（まだの層は仮の値で埋める） */
function promote(kind: Kind, size: number, gl: WebGLRenderer, tier: QualityTier): void {
  const s = slots[kind]
  if (!s || s.full) return
  const n = ARRAY_LAYERS.length
  const data = new Uint8Array(size * size * 4 * n)
  // 4 byte の画素を Uint32 で埋める（RGBA の順のバイト列は little-endian の整数 r | g<<8 | b<<16 | a<<24）
  const view = new Uint32Array(data.buffer)
  const le = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1
  ARRAY_LAYERS.forEach((l, i) => {
    const [r, g, b, al] = placeholder(kind, l)
    const v = le ? (r | (g << 8) | (b << 16) | (al << 24)) >>> 0 : ((r << 24) | (g << 16) | (b << 8) | al) >>> 0
    view.fill(v, i * size * size, (i + 1) * size * size)
  })
  const t = s.tex
  t.image = { data, width: size, height: size, depth: n }
  t.generateMipmaps = true
  t.minFilter = LinearMipmapLinearFilter
  t.anisotropy = Math.min(tier === 'high' ? 8 : 4, gl.capabilities.getMaxAnisotropy())
  t.clearLayerUpdates()
  s.size = size
  s.full = true
  s.fullPending = true
  t.onUpdate = () => {
    s.fullPending = false
  }
  t.needsUpdate = true
}

function decodeJob(
  bmp: ImageBitmap,
  size: number,
  out: { pixels: Uint8ClampedArray | null },
): Generator<void, void, void> {
  return (function* () {
    let ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null = null
    if (typeof OffscreenCanvas !== 'undefined') {
      ctx = new OffscreenCanvas(size, size).getContext('2d', { willReadFrequently: true })
    } else {
      const c = document.createElement('canvas')
      c.width = size
      c.height = size
      ctx = c.getContext('2d', { willReadFrequently: true })
    }
    if (!ctx) throw new Error('2d canvas is not available')
    ctx.drawImage(bmp, 0, 0, size, size)
    // three の Cache が有効なら同じ ImageBitmap を後で返すので閉じない
    if (!Cache.enabled) bmp.close()
    yield
    out.pixels = ctx.getImageData(0, 0, size, size).data
  })()
}

async function loadAll(gl: WebGLRenderer, tier: QualityTier, url: (p: string) => string, gen: number): Promise<void> {
  const a = getArrays()
  const loader = new ImageBitmapLoader()
  loader.setOptions({ colorSpaceConversion: 'none', premultiplyAlpha: 'none', imageOrientation: 'from-image' })
  for (const l of ARRAY_LAYERS) {
    for (const kind of ['color', 'normal', 'arm'] as const) {
      const { path, size } = fileOf(kind, l, tier)
      try {
        const bmp = await loader.loadAsync(url(path))
        if (gen !== generation) return
        const out: { pixels: Uint8ClampedArray | null } = { pixels: null }
        await enqueue(`arrays/${kind}/${l}`, decodeJob(bmp, size, out))
        if (gen !== generation) return
        const pixels = out.pixels
        if (!pixels) throw new Error('decode produced no pixels')
        const s = slots[kind]
        if (!s) continue
        promote(kind, size, gl, tier)
        const li = LAYER[l]
        const dst = (s.tex.image as { data: Uint8Array }).data
        const rowsPerStep = 128
        await enqueue(
          `arrays/${kind}/${l}/copy`,
          (function* () {
            for (let r = 0; r < size; r += rowsPerStep) {
              // release の後は古い画素の配列へ書かない
              if (gen !== generation) return
              copyRows(dst, li, size, pixels, r, Math.min(size, r + rowsPerStep))
              yield
            }
          })(),
        )
        if (gen !== generation) return
        if (!s.fullPending) s.tex.addLayerUpdate(li)
        s.tex.needsUpdate = true
        a.progress.loaded++
      } catch (error) {
        if (gen !== generation) return
        a.progress.failed++
        reportOnce(`arrays:${path}`, `[textureArrays] failed to load ${path}; the layer keeps its mean colour.`, error)
      }
    }
  }
}

/**
 * 使う部品が 0 になったときの後片付け: GPU のテクスチャを dispose し、CPU の画素を 1×1 の仮の値へ戻し、
 * 読み込みを打ち切る（テクスチャとオブジェクトの参照は変えない）。
 */
function release(): void {
  releaseTimer = null
  if (users > 0 || !arrays) return
  generation++
  loading = null
  for (const kind of ['color', 'normal', 'arm'] as const) {
    const s = slots[kind]
    if (!s) continue
    const t = s.tex
    const n = ARRAY_LAYERS.length
    const data = new Uint8Array(4 * n)
    ARRAY_LAYERS.forEach((l, i) => data.set(placeholder(kind, l), i * 4))
    t.image = { data, width: 1, height: 1, depth: n }
    t.generateMipmaps = false
    t.minFilter = LinearFilter
    t.anisotropy = 1
    t.clearLayerUpdates()
    t.onUpdate = null
    s.size = 1
    s.full = false
    s.fullPending = false
    // GPU の資源だけを返す。次に描くときは three が今の image（1×1）から作り直す
    t.dispose()
    t.needsUpdate = true
  }
  arrays.progress.loaded = 0
  arrays.progress.failed = 0
}

/** 地形と岩の配列テクスチャ（同期。最初は 1×1 の仮の値で、読み込みが進むと中身が替わる） */
export function useMaterialArrays(): MaterialArrays {
  const gl = useThree((s) => s.gl)
  const url = useAssetUrl()
  const a = getArrays()
  useEffect(() => {
    users++
    if (releaseTimer !== null) {
      clearTimeout(releaseTimer)
      releaseTimer = null
    }
    if (!loading) {
      loading = getQualityTier()
      void loadAll(gl, loading, url, generation)
    }
    return () => {
      users--
      if (users === 0 && releaseTimer === null) releaseTimer = setTimeout(release, 0)
    }
  }, [gl, url])
  return a
}
