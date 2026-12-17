/**
 * 海の環境マップの代わり（Spec §5.C）。envState.oceanEnv（B の海用の PMREM）が無いときだけ使う。
 *
 * - 上半球は晴れた空の明るさの勾配（天頂の濃い青 → 地平線の明るい白っぽい青）、下半球は深い海の色 (0.02, 0.07, 0.11)。
 *   太陽の円盤は入れない（PMREM が NaN になる。太陽の映り込みは three の直接光の GGX が描く）。
 * - PMREM の内部の描画先は半精度の浮動小数点なので、描けない端末では null を返す（海は空の LUT の映り込みで代える）。
 */
import {
  BackSide,
  BufferAttribute,
  Mesh,
  MeshBasicMaterial,
  PMREMGenerator,
  Scene,
  SphereGeometry,
  type Texture,
  type WebGLRenderer,
  type WebGLRenderTarget,
} from 'three'
import { reportOnce } from '../debug'

/** 半精度の浮動小数点の描画先が作れるか */
export function canRenderHalfFloat(gl: WebGLRenderer): boolean {
  const ext = gl.extensions
  return ext.has('EXT_color_buffer_half_float') || ext.has('EXT_color_buffer_float')
}

function smooth(e0: number, e1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)))
  return t * t * (3 - 2 * t)
}

/** 空の向き y（−1〜1）の線形の放射輝度 */
function skyRadiance(y: number, out: [number, number, number]): [number, number, number] {
  if (y < 0) {
    // 地平線のすぐ下は空の映り込みで明るく、下へ向かって深い海の色へ
    const t = smooth(0, -0.25, y)
    out[0] = 0.55 * (1 - t) + 0.02 * t
    out[1] = 0.7 * (1 - t) + 0.07 * t
    out[2] = 0.9 * (1 - t) + 0.11 * t
    return out
  }
  const h = Math.pow(1 - y, 4)
  out[0] = 0.13 + 0.62 * h
  out[1] = 0.3 + 0.52 * h
  out[2] = 0.72 + 0.3 * h
  return out
}

export interface FallbackEnv {
  texture: Texture
  dispose(): void
}

/** 勾配の空を PMREM にする。作れなければ null */
export function makeFallbackOceanEnv(gl: WebGLRenderer): FallbackEnv | null {
  if (!canRenderHalfFloat(gl)) return null
  let rt: WebGLRenderTarget | null = null
  const geo = new SphereGeometry(10, 48, 32)
  const pos = geo.getAttribute('position')
  const col = new Float32Array(pos.count * 3)
  const c: [number, number, number] = [0, 0, 0]
  for (let i = 0; i < pos.count; i++) {
    skyRadiance(pos.getY(i) / 10, c)
    col[i * 3] = c[0]
    col[i * 3 + 1] = c[1]
    col[i * 3 + 2] = c[2]
  }
  geo.setAttribute('color', new BufferAttribute(col, 3))
  const mat = new MeshBasicMaterial({ side: BackSide, vertexColors: true, toneMapped: false, fog: false })
  const scene = new Scene()
  scene.add(new Mesh(geo, mat))
  const pmrem = new PMREMGenerator(gl)
  try {
    rt = pmrem.fromScene(scene, 0, 0.1, 100)
  } catch (error) {
    reportOnce('ocean:env', '[Ocean] fallback environment failed; using the sky LUT reflection.', error)
    rt = null
  } finally {
    pmrem.dispose()
    geo.dispose()
    mat.dispose()
  }
  if (!rt) return null
  const target = rt
  target.texture.name = 'ocean/fallbackEnv'
  return { texture: target.texture, dispose: () => target.dispose() }
}
