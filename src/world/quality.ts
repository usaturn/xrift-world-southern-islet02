/**
 * 品質ティアと VR の判定（Spec §4.2・§8）。
 *
 * - ティア（high / low）は読み込み時に 1 回だけ決める。上書き（プレビューの ?q=）があればそれ。
 *   UA が単体 VR なら low。matchMedia('(hover: hover) and (pointer: fine)') が真なら high、偽なら low。
 * - VR は gl.xr の sessionstart / sessionend で更新する（再描画あり、tier は変えない）。
 *   VR に入ると GLOBAL_UNIFORMS.uDetail = 0、出ると 1。プレビューの ?xr=sim は VR 中として扱う。
 */
import { useThree } from '@react-three/fiber'
import { useEffect, useSyncExternalStore } from 'react'
import type { WebGLRenderer } from 'three'
import { debugHooks } from './debug'
import { GLOBAL_UNIFORMS } from './uniforms'

export type QualityTier = 'high' | 'low'
export interface QualityCaps {
  halfFloatRT: boolean
  maxAnisotropy: number
  maxTextureSize: number
  maxSamplers: number
}

let override: QualityTier | null = null
let decided: QualityTier | null = null

/** プレビュー専用。getQualityTier の最初の呼び出しより前に呼ぶ */
export function setQualityOverride(tier: QualityTier | null): void {
  override = tier
  decided = null
}

/** 初回の呼び出しで決めて以後変えない */
export function getQualityTier(): QualityTier {
  if (decided) return decided
  if (override) {
    decided = override
    return decided
  }
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : ''
  if (/OculusBrowser|Quest|Pico|Wolvic|MobileVR/i.test(ua)) {
    decided = 'low'
    return decided
  }
  const fine =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(hover: hover) and (pointer: fine)').matches
  decided = fine ? 'high' : 'low'
  return decided
}

// ---- VR の状態（モジュールに 1 つ） ----
let xrPresenting = false
const xrListeners = new Set<() => void>()

function currentXr(): boolean {
  return xrPresenting || debugHooks.xrSim
}

function applyXr(): void {
  GLOBAL_UNIFORMS.uDetail.value = currentXr() ? 0 : 1
  for (const l of xrListeners) l()
}

function subscribeXr(cb: () => void): () => void {
  xrListeners.add(cb)
  return () => {
    xrListeners.delete(cb)
  }
}

/** VR 中か（?xr=sim を含む）。毎フレームの処理から呼んでよい */
export function isXr(): boolean {
  return currentXr()
}

/** プレビューの ?xr=sim を反映する（debugHooks.xrSim を書いた後に呼ぶ） */
export function refreshXr(): void {
  applyXr()
}

const capsCache = new WeakMap<WebGLRenderer, QualityCaps>()

function capsOf(gl: WebGLRenderer): QualityCaps {
  let c = capsCache.get(gl)
  if (!c) {
    const ext = gl.extensions
    c = {
      halfFloatRT: ext.has('EXT_color_buffer_float') || ext.has('EXT_color_buffer_half_float'),
      maxAnisotropy: gl.capabilities.getMaxAnisotropy(),
      maxTextureSize: gl.capabilities.maxTextureSize,
      maxSamplers: gl.capabilities.maxTextures,
    }
    capsCache.set(gl, c)
  }
  return c
}

/** ティア・VR・端末の能力。xr が変わると再描画する（tier は変わらない） */
export function useQuality(): { tier: QualityTier; xr: boolean; caps: QualityCaps } {
  const gl = useThree((s) => s.gl)
  useEffect(() => {
    const xr = gl.xr
    const onStart = () => {
      xrPresenting = true
      applyXr()
    }
    const onEnd = () => {
      xrPresenting = false
      applyXr()
    }
    xr.addEventListener('sessionstart', onStart)
    xr.addEventListener('sessionend', onEnd)
    if (xr.isPresenting !== xrPresenting) {
      xrPresenting = xr.isPresenting
      applyXr()
    }
    return () => {
      xr.removeEventListener('sessionstart', onStart)
      xr.removeEventListener('sessionend', onEnd)
    }
  }, [gl])
  const xr = useSyncExternalStore(subscribeXr, currentXr, currentXr)
  return { tier: getQualityTier(), xr, caps: capsOf(gl) }
}
