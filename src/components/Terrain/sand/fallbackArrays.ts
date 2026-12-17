/**
 * 地形の材質に色・ARM の配列テクスチャが渡されなかったときの代わり（暫定。Terrain/index.tsx が
 * makeTerrainMaterial(tier, arrays) と MaterialArrays を渡すようになったら使われない）。
 *
 * - 本番: ASSET_STATS の平均色・平均の AO と粗さの 1×1×5（砂は平らな色になる。法線は渡された配列を使う）。
 *   ほかの部品（G のスカートなど）が bindSandArrays で本物の配列を入れれば、共有の uniform なのでそちらが使われる。
 * - 開発（import.meta.env.DEV）: textureArrays と同じ画像・同じ詰め方（行を下から）で読む。dev の baseUrl は '/'。
 *   読み込みの間は jobs に待ちの生成を置く（プレビューの準備の判定が jobs.pending を見るため）。
 */
import {
  DataArrayTexture,
  ImageBitmapLoader,
  LinearFilter,
  LinearMipmapLinearFilter,
  NoColorSpace,
  RepeatWrapping,
  RGBAFormat,
  SRGBColorSpace,
  UnsignedByteType,
} from 'three'
import { ASSET_STATS } from '../../../world/assetStats'
import { reportOnce } from '../../../world/debug'
import { enqueue } from '../../../world/jobs'
import type { QualityTier } from '../../../world/quality'
import { ARRAY_LAYERS } from '../../../world/textureArrays'

type Kind = 'color' | 'arm'

function linearToSrgb8(v: number): number {
  const s = v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055
  return Math.max(0, Math.min(255, Math.round(s * 255)))
}

function texel(kind: Kind, l: (typeof ARRAY_LAYERS)[number]): [number, number, number, number] {
  const st = ASSET_STATS[l]
  if (kind === 'color') return [linearToSrgb8(st.meanLinear[0]), linearToSrgb8(st.meanLinear[1]), linearToSrgb8(st.meanLinear[2]), 255]
  return [Math.round(st.aoMean * 255), Math.round(st.roughMean * 255), 128, 255]
}

function makeArray(kind: Kind, size: number): DataArrayTexture {
  const n = ARRAY_LAYERS.length
  const d = new Uint8Array(size * size * 4 * n)
  ARRAY_LAYERS.forEach((l, i) => {
    const px = texel(kind, l)
    for (let p = 0; p < size * size; p++) d.set(px, (i * size * size + p) * 4)
  })
  const t = new DataArrayTexture(d, size, size, n)
  t.name = `terrain/fallback/${kind}`
  t.format = RGBAFormat
  t.type = UnsignedByteType
  t.colorSpace = kind === 'color' ? SRGBColorSpace : NoColorSpace
  t.wrapS = RepeatWrapping
  t.wrapT = RepeatWrapping
  t.magFilter = LinearFilter
  t.minFilter = size > 1 ? LinearMipmapLinearFilter : LinearFilter
  t.generateMipmaps = size > 1
  t.unpackAlignment = 4
  t.needsUpdate = true
  return t
}

export interface FallbackArrays {
  color: DataArrayTexture
  arm: DataArrayTexture
  dispose(): void
}

/** 開発用: 画像を読んで配列を作る。読み込みの間は jobs に待ちを置く */
function loadDev(tier: QualityTier, out: { color: DataArrayTexture; arm: DataArrayTexture; alive: boolean }): void {
  const files = (kind: Kind, l: string) =>
    kind === 'arm'
      ? { path: `${tier === 'high' ? 'tex/512' : 'tex/256'}/${l}_${l.startsWith('sand') ? 'arh' : 'arm'}.jpg`, size: tier === 'high' ? 512 : 256 }
      : { path: `${tier === 'high' ? 'tex/1k' : 'tex/512'}/${l}_color.jpg`, size: tier === 'high' ? 1024 : 512 }
  const state = { done: false }
  void enqueue(
    'terrain/fallbackArrays/wait',
    (function* () {
      while (!state.done && out.alive) yield
    })(),
  )
  const loader = new ImageBitmapLoader()
  loader.setOptions({ colorSpaceConversion: 'none', premultiplyAlpha: 'none', imageOrientation: 'from-image' })
  const run = async () => {
    for (const kind of ['color', 'arm'] as const) {
      const size = files(kind, 'sand_dry').size
      const n = ARRAY_LAYERS.length
      const data = new Uint8Array(size * size * 4 * n)
      for (let li = 0; li < n; li++) {
        const l = ARRAY_LAYERS[li]
        const { path } = files(kind, l)
        try {
          const bmp = await loader.loadAsync(`/${path}`)
          if (!out.alive) return
          const c = new OffscreenCanvas(size, size).getContext('2d', { willReadFrequently: true })
          if (!c) throw new Error('2d canvas is not available')
          c.drawImage(bmp, 0, 0, size, size)
          const px = c.getImageData(0, 0, size, size).data
          const row = size * 4
          const base = li * size * row
          for (let r = 0; r < size; r++) data.set(px.subarray(r * row, (r + 1) * row), base + (size - 1 - r) * row)
        } catch (error) {
          reportOnce(`terrain/fallback:${path}`, `[terrain] fallback array: failed to load ${path}`, error)
          const t = texel(kind, l)
          for (let p = 0; p < size * size; p++) data.set(t, (li * size * size + p) * 4)
        }
      }
      if (!out.alive) return
      const old = out[kind]
      // 同じ参照を保つため、中身だけを入れ替える（フィルタの変更で three が新しい WebGL のテクスチャを作る）
      old.image = { data, width: size, height: size, depth: n }
      old.minFilter = LinearMipmapLinearFilter
      old.generateMipmaps = true
      old.anisotropy = tier === 'high' ? 8 : 4
      old.needsUpdate = true
    }
  }
  void run().finally(() => {
    state.done = true
  })
}

/** 色と ARM の代わりの配列を作る。dispose で GPU の資源を返し、開発用の読み込みを止める */
export function makeFallbackArrays(tier: QualityTier): FallbackArrays {
  const out = { color: makeArray('color', 1), arm: makeArray('arm', 1), alive: true }
  if (import.meta.env.DEV) loadDev(tier, out)
  return {
    color: out.color,
    arm: out.arm,
    dispose() {
      out.alive = false
      out.color.dispose()
      out.arm.dispose()
    },
  }
}
