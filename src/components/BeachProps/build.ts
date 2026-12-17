/**
 * 浜の小物のまとめた形を作る（Spec §5.G）。jobs で区切って進め、ティアごとに 1 回だけ作る（use(promise) で待つ）。
 *
 * - 貝（1 回の描画）、サンゴ片と漂着物とガンガゼ（1 回）、ヤシの実（1 回、影を落とす）、海藻（1 回）、シーグラス（1 回）
 * - 各物は形の最も低い点から地面（meshHeightAt）へ沈める（埋める割合は置いた姿勢の高さに対して）。
 * - 接地の検査（?probe=grounding）用に、物ごとの頂点を地面からの差の小さい順に並べた配列も返す。
 */
import { BufferAttribute, BufferGeometry, Euler, Matrix4, Quaternion, Vector3 } from 'three'
import { enqueue } from '../../world/jobs'
import type { CoastSample, IslandField } from '../../world/islandField'
import { palmRoots } from '../../world/layout/palms'
import type { PlacedProps, ShellPlacement, SmallPlacement } from '../../world/layout/props'
import type { QualityTier } from '../../world/quality'
import { mulberry32, randRange } from '../../world/rng'
import { buildShellPiece, SHELL_PATTERN, isBivalve, isGastropod, type ShellPiece } from '../../world/shellGeometry'
import { vnoise2 } from '../../world/noise'
import { Merger, newPart, placementMatrix, type ItemAttrs, type Part, type PlacedRecord } from './part'
import { coconut, coralPiece, fruitB, fruitT, huskHalf, pumice, rope, seaGlass, seaweedClump, spathe, srgbHex, urchin } from './shapes'

export interface ProbeItem {
  label: string
  positions: Float32Array
}

export interface ContactSpec {
  x: number
  y: number
  z: number
  r: number
  h: number
  directional: boolean
}

/** 砂のスカートを付ける物（楕円、yaw） */
export interface SkirtSource {
  x: number
  z: number
  rx: number
  rz: number
  yaw: number
  /** 盛り上がりの高さ（m） */
  h: number
}

export interface BuiltSmall {
  shells: BufferGeometry
  debris: BufferGeometry
  coconuts: BufferGeometry
  seaweed: BufferGeometry
  seaGlass: BufferGeometry
  probes: ProbeItem[]
  contacts: ContactSpec[]
  skirts: SkirtSource[]
  tris: number
}

const cs: CoastSample = { H: 0, sdf: 0, Ta: 0, Tas: 0, E: 0, seagrass: 0, rubble: 0, crestDepth: 0 }

function coastOf(field: IslandField, x: number, z: number): { H: number; Tas: number; E: number; sdf: number } {
  field.coastAt(x, z, cs)
  return { H: field.meshHeightAt(x, z), Tas: cs.Tas, E: cs.E, sdf: cs.sdf }
}

function partOf(piece: ShellPiece): Part {
  const p = newPart()
  p.pos = Array.from(piece.positions)
  p.nrm = Array.from(piece.normals)
  p.pat = Array.from(piece.uvs)
  p.edge = Array.from(piece.edge)
  const n = piece.positions.length / 3
  p.col = new Array(n * 3).fill(1)
  p.sub = new Array(n).fill(0)
  p.idx = Array.from(piece.index)
  return p
}

function scalePart(p: Part, s: number): Part {
  for (let i = 0; i < p.pos.length; i++) p.pos[i] *= s
  return p
}

const X = new Vector3(1, 0, 0)
const Y = new Vector3(0, 1, 0)
const Z = new Vector3(0, 0, 1)

/** 貝の安静の姿勢（Spec §5.G: 殻口を下か横、二枚貝の 25 % は凹面を上） */
function shellRest(s: ShellPlacement, part: Part, r: () => number): Quaternion {
  const q = new Quaternion()
  const tmp = new Quaternion()
  if (isGastropod(s.kind) && s.fragment !== 'shard') {
    // 巻きの軸のまわりの向き（殻口の向き）を少し回す
    q.setFromAxisAngle(Y, (r() * 2 - 1) * 0.45)
    if (r() < 0.6) tmp.setFromAxisAngle(X, Math.PI / 2) // 殻口を下
    else tmp.setFromAxisAngle(Z, (r() < 0.5 ? 1 : -1) * Math.PI * (0.45 + 0.08 * r())) // 殻口を横
    q.premultiply(tmp)
  } else if (isBivalve(s.kind) && s.fragment === 'none') {
    if (s.concaveUp) q.setFromAxisAngle(X, Math.PI)
  } else if (s.kind === 'cowrie') {
    if (r() < 0.2) q.setFromAxisAngle(Z, (r() < 0.5 ? 1 : -1) * 1.2)
  } else if (s.kind === 'sanddollar') {
    if (r() < 0.15) q.setFromAxisAngle(X, Math.PI)
  } else {
    // 破片: 外側の面の平均の法線を上（65 %）か下へ
    const n = new Vector3()
    for (let i = 0; i < part.nrm.length / 3; i++) if (part.edge[i * 2] < 0.5) n.add(new Vector3(part.nrm[i * 3], part.nrm[i * 3 + 1], part.nrm[i * 3 + 2]))
    if (n.lengthSq() < 1e-8) n.set(0, 1, 0)
    n.normalize()
    const want = s.concaveUp || r() > 0.65 ? new Vector3(0, -1, 0) : new Vector3(0, 1, 0)
    q.setFromUnitVectors(n, want)
  }
  // 少しの傾き（低い 3 点で落ち着いた揺らぎ）
  tmp.setFromAxisAngle(new Vector3(r() - 0.5, 0, r() - 0.5).normalize(), (r() * 2 - 1) * 0.12)
  q.premultiply(tmp)
  return q
}

function condIndex(c: ShellPlacement['condition']): number {
  return c === 'fragment' ? 0 : c === 'worn' ? 1 : 2
}

function* buildShells(field: IslandField, pl: PlacedProps, tier: QualityTier, m: Merger, out: BuiltSmall): Generator<void, void, void> {
  const mat = new Matrix4()
  const all: ShellPlacement[] = [...pl.shells, ...pl.nerites]
  let k = 0
  for (const s of all) {
    const r = mulberry32(s.seed)
    const lod = tier === 'high' ? s.lod : (Math.min(2, s.lod + 1) as 0 | 1 | 2)
    const part = scalePart(partOf(buildShellPiece(s.kind, s.seed, lod, s.fragment)), s.size)
    const rest = shellRest(s, part, r)
    placementMatrix(field, s.x, s.z, s.yaw, 1, rest, 1, mat)
    const c = coastOf(field, s.x, s.z)
    const gastro = isGastropod(s.kind)
    const rec = m.add(
      field,
      part,
      mat,
      s.bury,
      (from, to) => {
        let top = -Infinity
        let low = Infinity
        for (let i = from; i < to; i++) {
          top = Math.max(top, m.pos[i * 3 + 1])
          low = Math.min(low, m.pos[i * 3 + 1])
        }
        const hgt = top - c.H
        // 殻の中の砂: 巻貝は殻口の高さまで、凹面を上の二枚貝は底に少し
        const sandY = c.H + (gastro ? 0.4 : s.concaveUp ? 0.3 : 0.55) * Math.max(0, hgt)
        let hole: ItemAttrs['hole']
        if (s.hole) {
          // 上半分の頂点を 1 つ選ぶ
          const mid = (top + low) / 2
          const cand: number[] = []
          for (let i = from; i < to; i++) if (m.pos[i * 3 + 1] > mid) cand.push(i)
          if (cand.length > 0) {
            const i = cand[Math.floor(r() * cand.length)]
            hole = [m.pos[i * 3], m.pos[i * 3 + 1], m.pos[i * 3 + 2], randRange(r, 0.0012, 0.0019)]
          }
        }
        const bleach = s.bleach * (s.band === 'old' ? 1.06 : 1)
        return { ground: [c.H, c.Tas, c.E, sandY], item: [SHELL_PATTERN[s.kind], (s.seed % 9973) / 9973, condIndex(s.condition), bleach], hole }
      },
      `shell/${s.kind}/${s.fragment}`,
      s.x,
      s.z,
      s.size * 0.5,
    )
    out.contacts.push({ x: s.x, y: c.H, z: s.z, r: s.size * 0.42, h: rec.h, directional: true })
    if (s.size > 0.045) out.skirts.push({ x: s.x, z: s.z, rx: s.size * 0.62, rz: s.size * 0.62, yaw: 0, h: 0.008 })
    if (++k % 12 === 0) yield
  }
}

function itemAttrs(c: { H: number; Tas: number; E: number }, seed: number, bleach: number, fresh: number): ItemAttrs {
  return { ground: [c.H, c.Tas, c.E, c.H], item: [(seed % 9973) / 9973, bleach, fresh, 0] }
}

/** V07・V06 の近く（high だけ）は細かい形にする */
function detailAt(tier: QualityTier, x: number, z: number): number {
  if (tier !== 'high') return 0
  return Math.hypot(x + 7.2, z + 24.8) < 6.5 || Math.hypot(x - 1, z + 24.3) < 4.5 ? 1 : 0
}

function* buildDebris(field: IslandField, pl: PlacedProps, tier: QualityTier, m: Merger, out: BuiltSmall): Generator<void, void, void> {
  const mat = new Matrix4()
  let k = 0
  // サンゴ片（枝を横に寝かせる）
  for (const s of pl.coral) {
    const part = coralPiece(s.seed, s.size, detailAt(tier, s.x, s.z))
    const r = mulberry32(s.seed)
    const rest = new Quaternion().setFromAxisAngle(X, r() * Math.PI * 2)
    placementMatrix(field, s.x, s.z, s.yaw, 1, rest, 1, mat)
    const c = coastOf(field, s.x, s.z)
    const rec = m.add(field, part, mat, s.bury, () => itemAttrs(c, s.seed, s.bleach * (s.band === 'old' ? 1.05 : 1), 0), 'coral', s.x, s.z, s.size * 0.5)
    out.contacts.push({ x: s.x, y: c.H, z: s.z, r: s.size * 0.3, h: rec.h, directional: true })
    if (s.size > 0.1) out.skirts.push({ x: s.x, z: s.z, rx: s.size * 0.55, rz: s.size * 0.25, yaw: s.yaw, h: 0.008 })
    if (++k % 10 === 0) yield
  }
  for (const d of pl.debris) {
    const r = mulberry32(d.seed)
    let part: Part
    let rest: Quaternion | null = null
    let draped = false
    if (d.kind === 'husk') {
      // ヤシの殻の半分: 外は灰褐色に褪せ、内は繊維の淡い褐色
      const weather = r()
      const outer = mixc(srgbHex(0x6f4b2c), srgbHex(0x8a8178), 0.3 + 0.6 * weather)
      const inner = mixc(srgbHex(0x9b7a52), srgbHex(0xa8987e), weather)
      part = huskHalf(d.seed, d.size, detailAt(tier, d.x, d.z), outer, inner)
      if (r() < 0.45) rest = new Quaternion().setFromAxisAngle(X, Math.PI)
    } else if (d.kind === 'pumice') {
      part = pumice(d.seed, d.size, mixc([0.38, 0.37, 0.34], [0.5, 0.48, 0.44], r()))
      rest = new Quaternion().setFromEuler(new Euler(r() * 6.28, r() * 6.28, r() * 6.28))
    } else if (d.kind === 'fruitT') {
      part = fruitT(d.seed, d.size, mixc(srgbHex(0x6a4a33), srgbHex(0x8e8272), r()))
    } else if (d.kind === 'fruitB') {
      part = fruitB(d.seed, d.size, mixc(srgbHex(0x5e4630), srgbHex(0x8d7a62), r()))
      rest = new Quaternion().setFromAxisAngle(Z, Math.PI / 2 + (r() - 0.5) * 0.3)
    } else if (d.kind === 'spathe') {
      part = spathe(d.seed, d.size, mixc(srgbHex(0x9b7a52), srgbHex(0xb0a38a), r()))
      if (r() < 0.35) rest = new Quaternion().setFromAxisAngle(X, Math.PI)
    } else {
      const ropeCols: Array<[number, number, number]> = [srgbHex(0x4a6f8a), srgbHex(0xb5762c), srgbHex(0x7d8a52)]
      part = rope(d.seed, d.size, ropeCols[Math.floor(r() * ropeCols.length) % ropeCols.length])
      draped = true
    }
    const c = coastOf(field, d.x, d.z)
    let rec: PlacedRecord
    if (draped) {
      rec = m.addDraped(field, part, d.x, d.z, d.yaw, 1, 0.003, () => itemAttrs(c, d.seed, d.bleach, 0), `debris/${d.kind}`, d.size * 0.5)
    } else {
      placementMatrix(field, d.x, d.z, d.yaw, 1, rest, 1, mat)
      rec = m.add(field, part, mat, d.bury, () => itemAttrs(c, d.seed, d.bleach, 0), `debris/${d.kind}`, d.x, d.z, d.size * 0.5)
    }
    out.contacts.push({ x: d.x, y: c.H, z: d.z, r: d.kind === 'spathe' || d.kind === 'rope' ? d.size * 0.2 : d.size * 0.4, h: rec.h, directional: true })
    if (d.kind === 'husk' || d.kind === 'fruitB') out.skirts.push({ x: d.x, z: d.z, rx: d.size * 0.62, rz: d.size * 0.5, yaw: d.yaw, h: 0.012 })
    if (++k % 8 === 0) yield
  }
  // 潮だまりのガンガゼ（水の中の岩の上。高さは潮だまりの底）
  for (const u of pl.urchins) {
    const part = urchin(u.seed, u.size)
    placementMatrix(field, u.x, u.z, u.yaw, 1, null, 1, mat)
    const c = coastOf(field, u.x, u.z)
    m.add(field, part, mat, 0.04, () => itemAttrs(c, u.seed, 1, 1), 'urchin', u.x, u.z, u.size * 0.5)
  }
}

function mixc(a: readonly number[], b: readonly number[], t: number): [number, number, number] {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]
}

function* buildCoconuts(field: IslandField, pl: PlacedProps, tier: QualityTier, m: Merger, out: BuiltSmall): Generator<void, void, void> {
  const mat = new Matrix4()
  let k = 0
  for (const cn of [pl.hermitCoconut, ...pl.coconuts]) {
    const r = mulberry32(cn.seed)
    const brown = mixc(srgbHex(0x6f4b2c), srgbHex(0x9b7a52), r())
    const col = cn.green ? mixc(srgbHex(0x5f7a2a), brown, 0.25 * r()) : brown
    const part = coconut(cn.seed, cn.size, cn === pl.hermitCoconut ? (tier === 'high' ? 1 : 0) : detailAt(tier, cn.x, cn.z), col, cn.split)
    const rest = new Quaternion().setFromAxisAngle(X, r() * Math.PI * 2)
    if (!cn.split) rest.premultiply(new Quaternion().setFromAxisAngle(Z, (r() - 0.5) * 0.35))
    placementMatrix(field, cn.x, cn.z, cn.yaw, 1, cn.split ? null : rest, 1, mat)
    const c = coastOf(field, cn.x, cn.z)
    const rec = m.add(field, part, mat, cn.bury, () => itemAttrs(c, cn.seed, 1, cn.green ? 1 : 0), cn.split ? 'coconut/split' : 'coconut', cn.x, cn.z, cn.size * 0.5)
    out.contacts.push({ x: cn.x, y: c.H, z: cn.z, r: cn.size * 0.42, h: rec.h, directional: false })
    out.skirts.push({ x: cn.x, z: cn.z, rx: cn.size * (cn.split ? 0.9 : 0.62), rz: cn.size * 0.5, yaw: cn.yaw, h: 0.012 })
    if (++k % 8 === 0) yield
  }
}

function* buildSeaweed(field: IslandField, pl: PlacedProps, tier: QualityTier, m: Merger, out: BuiltSmall): Generator<void, void, void> {
  let k = 0
  for (const s of pl.seaweed) {
    const part = seaweedClump(s.seed, s.size, detailAt(tier, s.x, s.z))
    const c = coastOf(field, s.x, s.z)
    // 海藻の帯と気胞の小分類はそのまま、aItem は新しさ（遡上帯は 1）
    const rec = m.addDraped(field, part, s.x, s.z, s.yaw, 1, 0.002, () => itemAttrs(c, s.seed, 1, s.band === 'swash' ? 1 : 0), 'seaweed', s.size * 0.5)
    out.contacts.push({ x: s.x, y: c.H, z: s.z, r: s.size * 0.4, h: rec.h, directional: true })
    if (++k % 6 === 0) yield
  }
}

function* buildSeaGlass(field: IslandField, pl: PlacedProps, m: Merger, out: BuiltSmall): Generator<void, void, void> {
  const mat = new Matrix4()
  for (const g of pl.seaGlass) {
    const part = seaGlass(g.seed, g.size, g.color)
    placementMatrix(field, g.x, g.z, g.yaw, 1, null, 1, mat)
    const c = coastOf(field, g.x, g.z)
    const rec = m.add(field, part, mat, g.bury, () => itemAttrs(c, g.seed, 1, 0), 'seaglass', g.x, g.z, g.size * 0.5)
    out.contacts.push({ x: g.x, y: c.H, z: g.z, r: g.size * 0.4, h: rec.h, directional: true })
  }
  yield
}

/** 物ごとの頂点の範囲から接地の検査の配列を作る */
function addProbes(field: IslandField, m: Merger, out: BuiltSmall, prefix: string): void {
  for (const rec of m.records) out.probes.push({ label: `${prefix}:${rec.label}`, positions: m.probePositions(field, rec) })
}

const cache = new Map<string, Promise<BuiltSmall>>()

/** 小物のまとめた形（ティアごとに 1 回）。probe が真なら接地の検査の配列も作る */
export function loadSmallProps(field: IslandField, pl: PlacedProps, tier: QualityTier, probe: boolean): Promise<BuiltSmall> {
  const key = `${tier}|${probe ? 1 : 0}`
  let p = cache.get(key)
  if (!p) {
    const out: BuiltSmall = {
      shells: new BufferGeometry(),
      debris: new BufferGeometry(),
      coconuts: new BufferGeometry(),
      seaweed: new BufferGeometry(),
      seaGlass: new BufferGeometry(),
      probes: [],
      contacts: [],
      skirts: [],
      tris: 0,
    }
    function* gen(): Generator<void, void, void> {
      const sh = new Merger()
      yield* buildShells(field, pl, tier, sh, out)
      out.shells = sh.build({ edge: true, hole: true })
      if (probe) addProbes(field, sh, out, 'shell')
      yield
      const db = new Merger()
      yield* buildDebris(field, pl, tier, db, out)
      out.debris = db.build({ edge: true, col: true, sub: true })
      if (probe) addProbes(field, db, out, 'debris')
      yield
      const cn = new Merger()
      yield* buildCoconuts(field, pl, tier, cn, out)
      out.coconuts = cn.build({ edge: true, col: true, sub: true })
      if (probe) addProbes(field, cn, out, 'coconut')
      yield
      const sw = new Merger()
      yield* buildSeaweed(field, pl, tier, sw, out)
      out.seaweed = sw.build({ edge: true, col: true, sub: true })
      if (probe) addProbes(field, sw, out, 'seaweed')
      yield
      const gl = new Merger()
      yield* buildSeaGlass(field, pl, gl, out)
      out.seaGlass = gl.build({ col: true })
      if (probe) addProbes(field, gl, out, 'seaglass')
      // 落ちたヤシの根元の盛り上がり（半径 0.6 m、高さ 0.1 m）
      for (const root of palmRoots()) out.skirts.push({ x: root.x, z: root.z, rx: 0.6, rz: 0.6, yaw: 0, h: 0.1 })
      for (const g of [out.shells, out.debris, out.coconuts, out.seaweed, out.seaGlass]) out.tris += (g.index?.count ?? 0) / 3
    }
    p = enqueue(`props/small/${tier}`, gen()).then(() => out)
    cache.set(key, p)
  }
  return p
}

// ---------------------------------------------------------------- 砂のスカート

/**
 * 砂のスカート（Spec §5.G）: 物の 1.2 倍の半径の円盤、盛り上がり、ぎざぎざの縁、頂点のアルファ 1 − r³。
 * 頂点は地面（meshHeightAt）に沿わせ、aGround = (地面の高さ, Tas, E, sdf)、aAlpha。
 */
export function buildSkirts(field: IslandField, sources: readonly SkirtSource[], tier: QualityTier): BufferGeometry {
  const nA = tier === 'high' ? 16 : 12
  const nR = 3
  const pos: number[] = []
  const nrm: number[] = []
  const gnd: number[] = []
  const alpha: number[] = []
  const idx: number[] = []
  const n = new Vector3()
  for (const s of sources) {
    const c = coastOf(field, s.x, s.z)
    const base = pos.length / 3
    const cy = Math.cos(s.yaw)
    const sy = Math.sin(s.yaw)
    const seed = (s.x * 13.1 + s.z * 7.7) % 100
    // 中心
    for (let j = 0; j <= nR; j++) {
      const rho = j / nR
      const count = j === 0 ? 1 : nA
      for (let i = 0; i < count; i++) {
        const a = (i / nA) * Math.PI * 2
        const jag = j === nR ? 1 + 0.22 * (vnoise2(Math.cos(a) * 2.5 + seed, Math.sin(a) * 2.5 + seed) * 2 - 1) + 0.08 * (vnoise2(a * 3 + seed, seed) * 2 - 1) : 1
        const lx = Math.cos(a) * s.rx * 1.2 * rho * jag
        const lz = Math.sin(a) * s.rz * 1.2 * rho * jag
        const x = s.x + lx * cy + lz * sy
        const z = s.z - lx * sy + lz * cy
        const g = field.meshHeightAt(x, z)
        const mound = s.h * Math.pow(Math.max(0, 1 - rho * rho), 1.5)
        pos.push(x, g + mound + 0.002, z)
        field.meshNormalAt(x, z, n)
        nrm.push(n.x, n.y, n.z)
        gnd.push(g, c.Tas, c.E, c.sdf)
        alpha.push(1 - rho * rho * rho)
      }
    }
    // 三角形: 中心と 1 周目
    for (let i = 0; i < nA; i++) idx.push(base, base + 1 + ((i + 1) % nA), base + 1 + i)
    for (let j = 1; j < nR; j++) {
      const r0 = base + 1 + (j - 1) * nA
      const r1 = base + 1 + j * nA
      for (let i = 0; i < nA; i++) {
        const a = r0 + i
        const b = r0 + ((i + 1) % nA)
        const c2 = r1 + i
        const d = r1 + ((i + 1) % nA)
        idx.push(a, b, c2, b, d, c2)
      }
    }
  }
  const g = new BufferGeometry()
  g.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3))
  g.setAttribute('normal', new BufferAttribute(new Float32Array(nrm), 3))
  g.setAttribute('aGround', new BufferAttribute(new Float32Array(gnd), 4))
  g.setAttribute('aAlpha', new BufferAttribute(new Float32Array(alpha), 1))
  g.setIndex(new BufferAttribute(pos.length / 3 > 65535 ? new Uint32Array(idx) : new Uint16Array(idx), 1))
  g.computeBoundingBox()
  g.computeBoundingSphere()
  return g
}

export type { SmallPlacement }
