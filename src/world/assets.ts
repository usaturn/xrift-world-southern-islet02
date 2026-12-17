/**
 * 素材のパスとテクスチャの設定（Spec §4.2）。素材は必ず `${baseUrl}name` で読む（baseUrl は / で終わる）。
 */
import { useXRift } from '@xrift/world-components'
import { useCallback } from 'react'
import { NoColorSpace, RepeatWrapping, SRGBColorSpace, type Texture, type WebGLRenderer } from 'three'
import type { QualityTier } from './quality'

/** `${baseUrl}${path}` を返す関数（path の先頭の / は外す） */
export function useAssetUrl(): (path: string) => string {
  const { baseUrl } = useXRift()
  return useCallback(
    (path: string) => {
      const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
      return `${base}${path.replace(/^\/+/, '')}`
    },
    [baseUrl],
  )
}

/** ティアのテクスチャのディレクトリ（high は 1024²、low は 512²） */
export function texDir(tier: QualityTier): 'tex/1k' | 'tex/512' {
  return tier === 'high' ? 'tex/1k' : 'tex/512'
}

/** color は SRGBColorSpace、data は NoColorSpace。RepeatWrapping、異方性 high 8 / low 4 */
export function configureTexture(t: Texture, kind: 'color' | 'data', gl: WebGLRenderer, tier: QualityTier): Texture {
  t.colorSpace = kind === 'color' ? SRGBColorSpace : NoColorSpace
  t.wrapS = RepeatWrapping
  t.wrapT = RepeatWrapping
  t.anisotropy = Math.min(tier === 'high' ? 8 : 4, gl.capabilities.getMaxAnisotropy())
  t.needsUpdate = true
  return t
}
