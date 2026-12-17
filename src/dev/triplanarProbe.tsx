/// <reference types="vite/client" />
/**
 * probe=triplanar: 三方向投影の向きの確かめ（Spec §4.3・§5.A の ?sun=az,el）。開発専用。
 *
 * 地面から 3 m 上に 2 m 角の板を 2 枚並べる。西の板は平らで、仮の地形の材質（配列テクスチャの sand_dry の法線を
 * triplanar.glsl の Y 面で掛ける）。東の板は同じ砂の高さの地図（ARH の B、行は下から = v が画像の上）で実際に凹凸を
 * 付けた格子で、法線の地図を使わない普通の材質。東の板は 2.4 m ずらした位置のテクスチャを引き、西の板と同じ模様に
 * する。軸の向きが合っていれば、低い太陽で 2 枚の陰影が同じ模様になる（逆なら明暗が反転する）。
 * 板の中心と、真上から見下ろす cam・look を console.info に出す。
 */
import { useEffect, useMemo, useState } from 'react'
import { BufferAttribute, BufferGeometry, ImageBitmapLoader, MeshStandardMaterial, PlaneGeometry } from 'three'
import { makeTerrainMaterial } from '../components/Terrain/material'
import { useAssetUrl } from '../world/assets'
import { height } from '../world/islandField'
import { getQualityTier } from '../world/quality'
import { useMaterialArrays } from '../world/textureArrays'

const P = { x: 1, z: -14, lift: 3, size: 2, gap: 2.4, amp: 0.03, scale: 2, grid: 256 } as const

async function loadHeight(url: string): Promise<{ data: Float32Array; size: number }> {
  const loader = new ImageBitmapLoader()
  loader.setOptions({ colorSpaceConversion: 'none', premultiplyAlpha: 'none', imageOrientation: 'from-image' })
  const bmp = await loader.loadAsync(url)
  const size = bmp.width
  const c = document.createElement('canvas')
  c.width = size
  c.height = size
  const ctx = c.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('2d canvas is not available')
  ctx.drawImage(bmp, 0, 0)
  const px = ctx.getImageData(0, 0, size, size).data
  // 行を下から詰める（v = 0 が画像の下。textureArrays と同じ向き）
  const data = new Float32Array(size * size)
  for (let r = 0; r < size; r++) for (let i = 0; i < size; i++) data[(size - 1 - r) * size + i] = px[(r * size + i) * 4 + 2] / 255
  return { data, size }
}

/** 双線形・繰り返しで高さの地図を引く（u, v は 0..1 の繰り返し） */
function sample(h: { data: Float32Array; size: number }, u: number, v: number): number {
  const n = h.size
  const x = (((u % 1) + 1) % 1) * n - 0.5
  const y = (((v % 1) + 1) % 1) * n - 0.5
  const i = Math.floor(x)
  const j = Math.floor(y)
  const fx = x - i
  const fy = y - j
  const at = (a: number, b: number) => h.data[(((b % n) + n) % n) * n + (((a % n) + n) % n)]
  return (at(i, j) * (1 - fx) + at(i + 1, j) * fx) * (1 - fy) + (at(i, j + 1) * (1 - fx) + at(i + 1, j + 1) * fx) * fy
}

export function TriplanarProbe() {
  const url = useAssetUrl()
  const arrays = useMaterialArrays()
  const tier = getQualityTier()
  const [hmap, setHmap] = useState<{ data: Float32Array; size: number } | null>(null)
  const y = height(P.x, P.z) + P.lift
  useEffect(() => {
    let alive = true
    loadHeight(url(`${tier === 'high' ? 'tex/512' : 'tex/256'}/sand_dry_arh.jpg`)).then(
      (h) => alive && setHmap(h),
      (e: unknown) => console.error('[probe] triplanar: failed to load the height map', e),
    )
    return () => {
      alive = false
    }
  }, [url, tier])
  const flat = useMemo(() => {
    const g = new PlaneGeometry(P.size, P.size, 1, 1)
    g.rotateX(-Math.PI / 2)
    const m = makeTerrainMaterial(tier, arrays.normal, arrays.layer.sand_dry)
    m.vertexColors = false
    m.color.set('#d8ccb0')
    return { g, m }
  }, [tier, arrays])
  const bumpy = useMemo(() => {
    if (!hmap) return null
    const n = P.grid
    const pos = new Float32Array((n + 1) * (n + 1) * 3)
    const x0 = P.x + P.gap / 2 - P.size / 2
    const z0 = P.z - P.size / 2
    for (let j = 0; j <= n; j++) {
      for (let i = 0; i <= n; i++) {
        const x = x0 + (i / n) * P.size
        const z = z0 + (j / n) * P.size
        // 西の板と同じテクスチャの位置: triplanar の Y 面は uv = (x, −z)/scale（+Y 面）
        const u = (x - P.gap) / P.scale
        const v = -z / P.scale
        const k = (j * (n + 1) + i) * 3
        pos[k] = x
        pos[k + 1] = y + P.amp * sample(hmap, u, v)
        pos[k + 2] = z
      }
    }
    const idx = new Uint32Array(n * n * 6)
    let p = 0
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const a = j * (n + 1) + i
        const b = (j + 1) * (n + 1) + i
        idx[p++] = a
        idx[p++] = b
        idx[p++] = b + 1
        idx[p++] = a
        idx[p++] = b + 1
        idx[p++] = a + 1
      }
    }
    const g = new BufferGeometry()
    g.setAttribute('position', new BufferAttribute(pos, 3))
    g.setIndex(new BufferAttribute(idx, 1))
    g.computeVertexNormals()
    const m = new MeshStandardMaterial({ color: '#d8ccb0', roughness: 0.92, metalness: 0 })
    return { g, m }
  }, [hmap, y])
  useEffect(() => {
    if (!bumpy) return
    console.info(
      `[probe] triplanar ${JSON.stringify({
        flatCenter: [P.x - P.gap / 2, +y.toFixed(3), P.z],
        bumpyCenter: [P.x + P.gap / 2, +y.toFixed(3), P.z],
        cam: [P.x, +(y + 3.2).toFixed(3), P.z],
        look: [P.x, +y.toFixed(3), P.z - 0.001],
        heightMap: hmap?.size,
      })}`,
    )
  }, [bumpy, hmap, y])
  useEffect(
    () => () => {
      flat.g.dispose()
      flat.m.dispose()
    },
    [flat],
  )
  useEffect(
    () => () => {
      bumpy?.g.dispose()
      bumpy?.m.dispose()
    },
    [bumpy],
  )
  return (
    <group name="triplanarProbe">
      <mesh geometry={flat.g} material={flat.m} position={[P.x - P.gap / 2, y, P.z]} />
      {bumpy ? <mesh geometry={bumpy.g} material={bumpy.m} /> : null}
    </group>
  )
}
