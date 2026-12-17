/// <reference types="vite/client" />
/**
 * プレビューの検査（Spec §3.6・§9.1・§9.5 N10・N11）。結果は console.info に 1 行の JSON で出す。開発専用。
 *
 * - probe=colliders: 立ち入りの壁の各辺の 0.2・0.5・0.8 の点と、各頂点から原点の向きへ 0.7 m 入った点で、上から
 *   下向きの world.castRay（地面の trimesh だけ）が当たり、当たった高さが height() と 2 cm 以内で一致する。
 *   壁は、各辺の中点の 1 m 内側から外向きに水平に撃ち（箱の当たりだけ）、内側の面に 1 ± 0.02 m で当たる。
 * - probe=swashacf: 主浜の点 (−1.5, −29.5) の水際を 1000 s から 240 s・0.25 s おきに runup で求め、平均周期
 *   （7.5 s = 30 標本）のずれでの自己相関と、隣り合う標本の跳びを出す。水際の位置は遡上の水位 R（静水面からの高さ）と、
 *   その点を通る岸に直交する線の上で heightAt = R になる水平の位置の両方を出す。判定は R で行う（後者は遡上の先端の速さ
 *   そのもので、寄せの始めに 0.25 s で 1〜2 m 進むため）。
 * - probe=farshadow: レイヤー 20 だけに置いた箱の影が、遠くの影の焼き込みで地形に落ちることを確かめる。
 * - probe=grounding: userData.grounding を持つ物（debug.ts の GroundingTag）の最も低い点（地面からの差が最小の頂点）が
 *   meshHeightAt から [−0.3 × 大きさ, +2 mm] にある。InstancedMesh はインスタンスごとに調べる。
 */
import { useRapier } from '@react-three/rapier'
import { useEffect, useMemo, useRef } from 'react'
import {
  Box3,
  BoxGeometry,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  type Object3D,
  type Scene,
  Vector3,
  type WebGLRenderer,
} from 'three'
import { LAYER_FAR_SHADOW, SWASH } from '../world/constants'
import type { GroundingTag } from '../world/debug'
import { height, type IslandField, wadeBoundary } from '../world/islandField'
import { useSafeFrame } from '../world/safeFrame'
import { runup } from '../world/swash'

// ---------------------------------------------------------------- colliders

export function ColliderProbe() {
  const { world, rapier, step } = useRapier()
  const state = useRef({ frames: 0, done: false })
  useSafeFrame('probe/colliders', () => {
    const s = state.current
    if (s.done) return
    s.frames++
    if (s.frames === 2) {
      // 止めた時刻（Physics paused）でも、加えた当たりを scene query の木に入れるため 1 回進める（固定の物だけ）
      step(1 / 60)
      return
    }
    if (s.frames < 4) return
    s.done = true
    const poly = wadeBoundary()
    const pts: Array<{ x: number; z: number; kind: string }> = []
    for (let i = 0; i < poly.length; i++) {
      const [x0, z0] = poly[i]
      const [x1, z1] = poly[(i + 1) % poly.length]
      for (const t of [0.2, 0.5, 0.8]) pts.push({ x: x0 + (x1 - x0) * t, z: z0 + (z1 - z0) * t, kind: `edge${i}@${t}` })
      const r = Math.hypot(x0, z0)
      pts.push({ x: x0 - (x0 / r) * 0.7, z: z0 - (z0 / r) * 0.7, kind: `vertex${i}-0.7` })
    }
    let hits = 0
    let maxErr = 0
    const fails: Array<{ kind: string; x: number; z: number; hitY: number | null; h: number }> = []
    const isTrimesh = (c: { shape: { type: number } }) => c.shape.type === rapier.ShapeType.TriMesh
    for (const p of pts) {
      const ray = new rapier.Ray({ x: p.x, y: 20, z: p.z }, { x: 0, y: -1, z: 0 })
      const hit = world.castRay(ray, 80, true, undefined, undefined, undefined, undefined, isTrimesh)
      const h = height(p.x, p.z)
      if (!hit) {
        fails.push({ kind: p.kind, x: +p.x.toFixed(2), z: +p.z.toFixed(2), hitY: null, h: +h.toFixed(3) })
        continue
      }
      const y = 20 - hit.timeOfImpact
      const err = Math.abs(y - h)
      maxErr = Math.max(maxErr, err)
      if (err > 0.02) fails.push({ kind: p.kind, x: +p.x.toFixed(2), z: +p.z.toFixed(2), hitY: +y.toFixed(3), h: +h.toFixed(3) })
      else hits++
    }
    // 壁: 各辺の中点の 1 m 内側から、外向きの法線の向きへ水平に撃つ（内側の面は辺の上なので toi ≈ 1）
    const isCuboid = (c: { shape: { type: number } }) => c.shape.type === rapier.ShapeType.Cuboid
    let wallOk = 0
    let wallMaxErr = 0
    const wallFails: Array<{ edge: number; toi: number | null }> = []
    for (let i = 0; i < poly.length; i++) {
      const [x0, z0] = poly[i]
      const [x1, z1] = poly[(i + 1) % poly.length]
      const L = Math.hypot(x1 - x0, z1 - z0)
      if (L < 1e-3) continue
      const mx = 0.5 * (x0 + x1)
      const mz = 0.5 * (z0 + z1)
      let nx = (z1 - z0) / L
      let nz = -(x1 - x0) / L
      if (nx * mx + nz * mz < 0) {
        nx = -nx
        nz = -nz
      }
      const ray = new rapier.Ray({ x: mx - nx, y: 0, z: mz - nz }, { x: nx, y: 0, z: nz })
      const hit = world.castRay(ray, 4, true, undefined, undefined, undefined, undefined, isCuboid)
      const toi = hit ? hit.timeOfImpact : null
      if (toi !== null) wallMaxErr = Math.max(wallMaxErr, Math.abs(toi - 1))
      if (toi === null || Math.abs(toi - 1) > 0.02) wallFails.push({ edge: i, toi: toi === null ? null : +toi.toFixed(3) })
      else wallOk++
    }
    const out = {
      points: pts.length,
      pass: fails.length === 0 && wallFails.length === 0,
      ok: hits,
      maxErr: +maxErr.toFixed(4),
      fails: fails.slice(0, 20),
      walls: { ok: wallOk, maxErr: +wallMaxErr.toFixed(4), fails: wallFails.slice(0, 20) },
    }
    console.info(`[probe] colliders ${JSON.stringify(out)}`)
  })
  return null
}

// ---------------------------------------------------------------- swashacf

function acf(a: number[], lag: number): number {
  const mu = a.reduce((s, v) => s + v, 0) / a.length
  let num = 0
  let den = 0
  for (let i = 0; i < a.length; i++) {
    den += (a[i] - mu) ** 2
    if (i + lag < a.length) num += (a[i] - mu) * (a[i + lag] - mu)
  }
  return den > 0 ? num / den : 0
}

function maxJump(a: number[]): number {
  let m = 0
  for (let i = 1; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - a[i - 1]))
  return m
}

export function swashAcfProbe(field: IslandField): void {
  const x0 = -1.5
  const z0 = -29.5
  const cs = { H: 0, sdf: 0, Ta: 0, Tas: 0, E: 0, seagrass: 0, rubble: 0, crestDepth: 0 }
  field.coastAt(x0, z0, cs)
  // 岸に直交する線（heightAt の上り坂の向き）
  const e = 0.5
  const gx = (field.heightAt(x0 + e, z0) - field.heightAt(x0 - e, z0)) / (2 * e)
  const gz = (field.heightAt(x0, z0 + e) - field.heightAt(x0, z0 - e)) / (2 * e)
  const gl = Math.hypot(gx, gz) || 1
  const ux = gx / gl
  const uz = gz / gl
  const st = { R: 0, u: 0, k: 0, A: 0, colliding: false }
  const R: number[] = []
  const P: number[] = []
  const dt = 0.25
  for (let i = 0; i < 240 / dt; i++) {
    const t = 1000 + i * dt
    const r = runup(t % SWASH.CYCLE, cs.Tas, cs.E, x0, z0, st).R
    let lo = -25
    let hi = 25
    for (let k = 0; k < 40; k++) {
      const m = 0.5 * (lo + hi)
      if (field.heightAt(x0 + ux * m, z0 + uz * m) < r) lo = m
      else hi = m
    }
    R.push(r)
    P.push(0.5 * (lo + hi))
  }
  const lag = Math.round(SWASH.T_MEAN / dt)
  const out = {
    point: [x0, z0],
    Tas: +cs.Tas.toFixed(3),
    E: +cs.E.toFixed(3),
    samples: R.length,
    lag,
    acfR: +acf(R, lag).toFixed(3),
    maxJumpR: +maxJump(R).toFixed(3),
    acfPos: +acf(P, lag).toFixed(3),
    maxJumpPos: +maxJump(P).toFixed(3),
    pass: acf(R, lag) < 0.8 && maxJump(R) < 0.3,
  }
  console.info(`[probe] swashacf ${JSON.stringify(out)}`)
}

// ---------------------------------------------------------------- grounding

interface GroundingResult {
  label: string
  gap: number
  size: number
  at: [number, number]
}

const tmpV = new Vector3()
const tmpM = new Matrix4()
const tmpW = new Matrix4()
const box = new Box3()

function lowestGap(field: IslandField, mesh: Mesh, world: Matrix4, step: number): { gap: number; x: number; z: number } {
  const pos = mesh.geometry.getAttribute('position')
  let gap = Infinity
  let gx = 0
  let gz = 0
  for (let i = 0; i < pos.count; i += step) {
    tmpV.fromBufferAttribute(pos, i).applyMatrix4(world)
    const g = tmpV.y - field.meshHeightAt(tmpV.x, tmpV.z)
    if (g < gap) {
      gap = g
      gx = tmpV.x
      gz = tmpV.z
    }
  }
  return { gap, x: gx, z: gz }
}

function sizeOf(mesh: Mesh, world: Matrix4, tag: GroundingTag): number {
  if (typeof tag === 'object' && tag.size) return tag.size
  if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox()
  box.copy(mesh.geometry.boundingBox as Box3).applyMatrix4(world)
  return box.getSize(tmpV).length()
}

export function groundingProbe(scene: Scene, field: IslandField): void {
  const results: GroundingResult[] = []
  scene.traverse((o: Object3D) => {
    const tag = o.userData.grounding as GroundingTag | undefined
    if (!tag) return
    const label = (typeof tag === 'object' && tag.label) || o.name || o.type
    const meshes: Mesh[] = []
    o.traverse((c) => {
      if ((c as Mesh).isMesh) meshes.push(c as Mesh)
    })
    for (const m of meshes) {
      m.updateWorldMatrix(true, false)
      const step = Math.max(1, Math.floor(m.geometry.getAttribute('position').count / 256))
      if (m instanceof InstancedMesh) {
        for (let i = 0; i < m.count; i++) {
          m.getMatrixAt(i, tmpM)
          tmpW.multiplyMatrices(m.matrixWorld, tmpM)
          const g = lowestGap(field, m, tmpW, step)
          results.push({ label: `${label}#${i}`, gap: g.gap, size: sizeOf(m, tmpW, tag), at: [g.x, g.z] })
        }
      } else {
        const g = lowestGap(field, m, m.matrixWorld, step)
        results.push({ label, gap: g.gap, size: sizeOf(m, m.matrixWorld, tag), at: [g.x, g.z] })
      }
    }
  })
  const fails = results.filter((r) => !(r.gap <= 0.002 && r.gap >= -0.3 * r.size))
  const out = {
    checked: results.length,
    pass: results.length > 0 && fails.length === 0,
    worstAbove: +Math.max(0, ...results.map((r) => r.gap)).toFixed(4),
    fails: fails.slice(0, 30).map((f) => ({ label: f.label, gap: +f.gap.toFixed(4), size: +f.size.toFixed(3), at: f.at.map((v) => +v.toFixed(2)) })),
  }
  console.info(`[probe] grounding ${JSON.stringify(out)}`)
}

// ---------------------------------------------------------------- remount

/** scene と renderer の、World が書き換えて戻すべき値 */
export function sceneSnapshot(gl: WebGLRenderer, scene: Scene): Record<string, unknown> {
  const tex = (t: unknown) => {
    if (!t) return null
    const x = t as { uuid?: string; isColor?: boolean; getHexString?: () => string; name?: string }
    if (x.isColor && x.getHexString) return `color:${x.getHexString()}`
    return `${x.name || 'texture'}:${x.uuid?.slice(0, 8)}`
  }
  return {
    environment: tex(scene.environment),
    environmentIntensity: scene.environmentIntensity,
    background: tex(scene.background),
    toneMapping: gl.toneMapping,
    toneMappingExposure: gl.toneMappingExposure,
    geometries: gl.info.memory.geometries,
    textures: gl.info.memory.textures,
    programs: gl.info.programs?.length ?? 0,
    children: scene.children.length,
  }
}


// ---------------------------------------------------------------- farshadow

/**
 * probe=farshadow: 遠くの影の焼き込みの確かめ。レイヤー 20 だけに、高さ 20 m の箱（6 m 角）を (40, 45) に置く
 * （本描画には写らない）。V09 のように動的な影の箱の外から見て、焼いた影が地形に落ちることを確かめる。
 */
export function FarShadowProbe() {
  const mesh = useMemo(() => {
    const m = new Mesh(new BoxGeometry(6, 20, 6), new MeshBasicMaterial())
    m.name = 'farShadowProbe'
    m.position.set(40, 10, 45)
    m.layers.set(LAYER_FAR_SHADOW)
    return m
  }, [])
  useEffect(
    () => () => {
      mesh.geometry.dispose()
      ;(mesh.material as MeshBasicMaterial).dispose()
    },
    [mesh],
  )
  return <primitive object={mesh} />
}
