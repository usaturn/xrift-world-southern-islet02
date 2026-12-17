/**
 * クロサギのふるまいと骨の姿勢（Spec §5.F）。純粋な計算（React を使わない）。表示は heronView.tsx、形は heron.ts。
 *
 * - 主浜の遡上帯の下の方 x ∈ [−30, 30] を 0.1〜0.3 m/s で歩き、2〜10 s 止まって水を見つめ、30〜90 s ごとに首を突き出して
 *   獲物を捕る。立つ所は、この先 6 s の水深（waterLevelAt − 地面）の最大が 4〜11 cm になる所（足が浸かる、跗蹠より浅い）。
 *   遡上の先端が来ると（0.6 s 先の水深が今より深くなる）半分ほどの確率で 1〜1.5 s 後ずさり、0.6 s 先の水深が 12 cm を
 *   超えるときは浅くなるまで斜面を上がる。
 * - 脅威が 20 m 以内で首を立てて止まり、15.5 m 以内で 2.5 Hz で羽ばたいて汀線に沿って 20 m 飛ぶ（高さ 2〜4 m の弧）。
 *   （Spec の 6 m から変えた。fauna.ts の HERON）
 * - 端末ごとに独立（worldTime.dt）。初期状態は 30 s の格子の時刻から決定的に進める（カニと同じ）。
 */
import { type Matrix4, Vector3 } from 'three'
import { SEED } from '../../world/constants'
import type { IslandField } from '../../world/islandField'
import { type FaunaPlan, HERON } from '../../world/layout/fauna'
import { randRange, stream, type Rng } from '../../world/rng'
import { waterLevelAt } from '../../world/waterSurface'
import { boneMatrix, HERON_DIM } from './heron'
import { warmStart } from './sim'

// ---------------------------------------------------------------- ふるまい

/** 好みの場所から汀線に沿ってこれ以上離れたら戻る向きに歩く（m） */
const HOME_RANGE = 2

export const H = {
  Stalk: 0,
  Freeze: 1,
  Strike: 2,
  Swallow: 3,
  Alert: 4,
  Fly: 5,
  Backoff: 6,
} as const

interface Foot {
  x: number
  y: number
  z: number
  swing: number
  sx: number
  sz: number
  ex: number
  ez: number
}

export interface HeronState {
  x: number
  z: number
  yaw: number
  vx: number
  vz: number
  speed: number
  st: number
  t: number
  tx: number
  tz: number
  dir: number
  strikeIn: number
  u: number
  flyDur: number
  fx0: number
  fz0: number
  fx1: number
  fz1: number
  peak: number
  flap: number
  airY: number
  feet: [Foot, Foot]
  pose: number[]
  rng: Rng
  /** 好みの場所（飛んで離れても歩いて戻る） */
  homeX: number
  homeZ: number
  nextFoot: number
  /** 遡上の先端に一度だけ反応する印 */
  frontSeen: boolean
  /** 短い後ずさり（時間で終わる）か、深い所から上がる後ずさりか */
  backShort: boolean
  /** 水深の確かめを間引く */
  depthT: number
  dNow: number
  dAhead: number
}

/** 姿勢の目標（首の 3 つの角・頭の下向き・体の前上がり・かがみ） */
const POSE = {
  relax: [0.45, -0.85, 0.95, 0.1, 0.45, 0],
  alert: [0.12, 0.05, 0.0, 0.05, 0.6, 0],
  hunt: [0.95, 0.65, 0.55, 0.75, 0.22, 0.7],
  strike: [1.35, 1.25, 1.05, 1.25, 0.05, 1],
  fly: [-0.35, 2.0, 1.1, 0.05, 0.0, 0],
} as const

function makeFoot(x: number, z: number): Foot {
  return { x, y: 0, z, swing: -1, sx: x, sz: z, ex: x, ez: z }
}

export function initHeron(plan: FaunaPlan, t0: number): HeronState {
  const r = stream(SEED, `heron/${t0}`)
  const { x, z, yaw } = plan.heron
  return {
    x,
    z,
    yaw,
    vx: 0,
    vz: 0,
    speed: 0,
    st: H.Freeze,
    t: randRange(r, 1, 4),
    tx: x,
    tz: z,
    dir: r() < 0.5 ? 1 : -1,
    strikeIn: randRange(r, 20, 60),
    u: 0,
    flyDur: 6,
    fx0: x,
    fz0: z,
    fx1: x,
    fz1: z,
    peak: 3,
    flap: 0,
    airY: 0,
    feet: [makeFoot(x - 0.03 * Math.cos(yaw), z + 0.03 * Math.sin(yaw)), makeFoot(x + 0.03 * Math.cos(yaw), z - 0.03 * Math.sin(yaw))],
    pose: [...POSE.hunt],
    rng: r,
    homeX: x,
    homeZ: z,
    nextFoot: 0,
    frontSeen: false,
    backShort: false,
    depthT: 0,
    dNow: 0,
    dAhead: 0,
  }
}

const tN = new Vector3()

function downhill(field: IslandField, x: number, z: number): { dx: number; dz: number; slope: number } {
  field.meshNormalAt(x, z, tN)
  const h = Math.hypot(tN.x, tN.z)
  if (h < 1e-5) return { dx: 0, dz: -1, slope: 0.01 }
  return { dx: tN.x / h, dz: tN.z / h, slope: Math.max(0.01, h / Math.max(0.2, tN.y)) }
}

export function depthAt(field: IslandField, x: number, z: number, t: number): number {
  return waterLevelAt(x, z, t) - field.meshHeightAt(x, z)
}

/** この先 6 s（1 s おき）の水深の最大 */
function maxDepth(field: IslandField, x: number, z: number, t: number): number {
  let m = -10
  for (let k = 0; k <= 6; k++) m = Math.max(m, depthAt(field, x, z, t + k))
  return m
}

/**
 * 立つ所: (x, z) から斜面の向きに −1.6〜+1.6 m の 9 点を比べ、この先 6 s の水深の最大が 7.5 cm に近い点
 * （決めるときだけ。waterLevelAt 63 回、約 0.3 ms）
 */
export function bandPoint(field: IslandField, x: number, z: number, t: number): [number, number] {
  const dh = downhill(field, x, z)
  let best: [number, number] = [x, z]
  let bestE = Infinity
  for (let k = -4; k <= 4; k++) {
    const px = x + dh.dx * k * 0.4
    const pz = z + dh.dz * k * 0.4
    const m = maxDepth(field, px, pz, t)
    const e = Math.abs(m - 0.075) + (m > 0.11 ? 1 : 0)
    if (e < bestE) {
      bestE = e
      best = [px, pz]
    }
  }
  // まだ遠ければもう一度（着地の後など）
  if (bestE > 0.05) {
    const [x1, z1] = best
    const d2 = downhill(field, x1, z1)
    for (let k = -4; k <= 4; k++) {
      const px = x1 + d2.dx * k * 0.4
      const pz = z1 + d2.dz * k * 0.4
      const m = maxDepth(field, px, pz, t)
      const e = Math.abs(m - 0.075) + (m > 0.11 ? 1 : 0)
      if (e < bestE) {
        bestE = e
        best = [px, pz]
      }
    }
  }
  return best
}

export interface Threat {
  x: number
  z: number
}

export function stepHeron(s: HeronState, dt: number, field: IslandField, t: number, threats: Threat[]): void {
  const r = s.rng
  s.t -= dt
  s.strikeIn -= dt
  // 水深（今と 0.6 s 先）。3 回に 1 回だけ求める
  s.depthT -= dt
  if (s.depthT <= 0 && s.st !== H.Fly) {
    s.depthT = 0.05
    s.dNow = depthAt(field, s.x, s.z, t)
    s.dAhead = depthAt(field, s.x, s.z, t + 0.6)
  }
  let td = Infinity
  let thx = 0
  let thz = 0
  for (const th of threats) {
    const d = Math.hypot(s.x - th.x, s.z - th.z)
    if (d < td) {
      td = d
      thx = th.x
      thz = th.z
    }
  }
  const dh = downhill(field, s.x, s.z)
  const ax = -dh.dz
  const az = dh.dx
  if (s.st !== H.Fly) {
    if (td < HERON.flushR) {
      // 汀線に沿って脅威から離れる向きへ 20 m
      let sgn = (s.x - thx) * ax + (s.z - thz) * az >= 0 ? 1 : -1
      if (s.x + ax * sgn * 20 > HERON.xMax || s.x + ax * sgn * 20 < HERON.xMin) sgn = -sgn
      const lx = s.x + ax * sgn * 20
      const lz = s.z + az * sgn * 20
      const [bx, bz] = bandPoint(field, lx, lz, t + 6)
      s.st = H.Fly
      s.u = 0
      s.fx0 = s.x
      s.fz0 = s.z
      s.fx1 = bx
      s.fz1 = bz
      s.peak = randRange(r, 2, 4)
      s.flyDur = Math.hypot(bx - s.x, bz - s.z) / 4.5 + 1.4
      s.flap = 0
    } else if (td < HERON.alertR && s.st !== H.Alert && s.st !== H.Backoff) {
      s.st = H.Alert
      s.t = randRange(r, 1, 3)
    }
  }
  // 遡上: 0.6 s 先に跗蹠（12 cm）より深くなるなら上がる。先端が来るときは半分ほどの確率で少し後ずさる
  if (s.st !== H.Fly) {
    if (s.dAhead > 0.12 && !(s.st === H.Backoff && !s.backShort)) {
      s.st = H.Backoff
      s.backShort = false
    } else if (!s.frontSeen && s.dNow < 0.01 && s.dAhead > 0.025) {
      s.frontSeen = true
      if (s.st !== H.Backoff && s.st !== H.Strike && r() < 0.55) {
        s.st = H.Backoff
        s.backShort = true
        s.t = randRange(r, 0.8, 1.5)
      }
    } else if (s.frontSeen && s.dNow < 0.005 && s.dAhead < 0.005) s.frontSeen = false
  }
  let dirx = 0
  let dirz = 0
  let vDes = 0
  let pose: readonly number[] = POSE.hunt
  switch (s.st) {
    case H.Stalk: {
      const dx = s.tx - s.x
      const dz = s.tz - s.z
      const d = Math.hypot(dx, dz)
      if (d > 1e-3) {
        dirx = dx / d
        dirz = dz / d
      }
      vDes = Math.min(0.22, d * 0.6)
      if (d < 0.05 || s.t <= 0) {
        s.st = H.Freeze
        s.t = randRange(r, 2, 10)
      }
      break
    }
    case H.Freeze: {
      if (s.strikeIn <= 0) {
        s.st = H.Strike
        s.t = 0.45
        s.strikeIn = randRange(r, 30, 90)
      } else if (s.t <= 0) {
        // 次の行き先: 汀線に沿って 0.3〜1.2 m、足を水に入れる深さへ。好みの場所（初期位置）から HOME_RANGE 以上離れたら戻る向き
        const along = (s.x - s.homeX) * ax + (s.z - s.homeZ) * az
        if (r() < 0.45) s.dir = -s.dir
        if (along > HOME_RANGE) s.dir = -1
        if (along < -HOME_RANGE) s.dir = 1
        if (s.x > HERON.xMax - 2) s.dir = ax > 0 ? -1 : 1
        if (s.x < HERON.xMin + 2) s.dir = ax > 0 ? 1 : -1
        const step = randRange(r, 0.3, 1.2)
        const [bx, bz] = bandPoint(field, s.x + ax * s.dir * step, s.z + az * s.dir * step, t)
        s.tx = bx
        s.tz = bz
        s.st = H.Stalk
        s.t = 20
      }
      break
    }
    case H.Strike: {
      pose = POSE.strike
      if (s.t <= 0) {
        s.st = H.Swallow
        s.t = 1.2
      }
      break
    }
    case H.Swallow: {
      pose = POSE.relax
      if (s.t <= 0) {
        s.st = H.Freeze
        s.t = randRange(r, 2, 6)
      }
      break
    }
    case H.Alert: {
      pose = POSE.alert
      // ゆっくり離れる
      if (td < HERON.alertR) {
        const sgn = (s.x - thx) * ax + (s.z - thz) * az >= 0 ? 1 : -1
        dirx = ax * sgn
        dirz = az * sgn
        vDes = s.t <= 0 ? 0.18 : 0
      } else if (s.t <= 0) {
        s.st = H.Freeze
        s.t = randRange(r, 2, 5)
      }
      break
    }
    case H.Backoff: {
      pose = POSE.alert
      dirx = -dh.dx
      dirz = -dh.dz
      vDes = s.backShort ? 0.35 : 0.5
      if (s.backShort ? s.t <= 0 : s.dAhead < 0.08 && s.dNow < 0.09) {
        s.st = H.Freeze
        s.t = randRange(r, 1, 4)
      }
      break
    }
    case H.Fly: {
      pose = POSE.fly
      s.u = Math.min(1, s.u + dt / s.flyDur)
      const u = s.u
      const e = u * u * (3 - 2 * u)
      const nx = s.fx0 + (s.fx1 - s.fx0) * e
      const nz = s.fz0 + (s.fz1 - s.fz0) * e
      if (dt > 0) {
        s.vx = (nx - s.x) / dt
        s.vz = (nz - s.z) / dt
      }
      s.x = nx
      s.z = nz
      s.speed = Math.hypot(s.vx, s.vz)
      s.airY = s.peak * Math.pow(Math.sin(Math.PI * u), 0.7)
      s.flap += dt * 2.5 * (u < 0.62 ? 1 : u < 0.86 ? 0.15 : 0.8)
      if (s.speed > 0.2) s.yaw += angDiff(s.yaw, Math.atan2(s.vx, s.vz)) * Math.min(1, dt * 4)
      if (u >= 1) {
        // 降りた所を新しい好みの場所にする
        s.homeX = s.x
        s.homeZ = s.z
        s.airY = 0
        s.vx = 0
        s.vz = 0
        s.speed = 0
        s.st = H.Alert
        s.t = randRange(r, 2, 4)
        for (const f of s.feet) {
          f.swing = -1
        }
        placeFeet(s, field, true)
      }
      break
    }
  }
  if (s.st !== H.Fly) {
    const ax2 = dirx * vDes - s.vx
    const az2 = dirz * vDes - s.vz
    const k = Math.min(1, dt * 3)
    s.vx += ax2 * k
    s.vz += az2 * k
    s.x += s.vx * dt
    s.z += s.vz * dt
    s.speed = Math.hypot(s.vx, s.vz)
    if (s.speed > 0.03) s.yaw += angDiff(s.yaw, Math.atan2(s.vx, s.vz)) * Math.min(1, dt * 2)
    // x の範囲
    s.x = Math.max(HERON.xMin, Math.min(HERON.xMax, s.x))
    stepFeet(s, field, dt)
  }
  // 姿勢を目標へ（突き出しは速く）
  const rate = s.st === H.Strike ? 14 : s.st === H.Fly ? 5 : 2.5
  for (let i = 0; i < s.pose.length; i++) s.pose[i] += (pose[i] - s.pose[i]) * Math.min(1, dt * rate)
}

function angDiff(a: number, b: number): number {
  let d = b - a
  while (d > Math.PI) d -= 2 * Math.PI
  while (d < -Math.PI) d += 2 * Math.PI
  return d
}

/** 足の置き場: 腰の真下から横へ 3 cm、前後は歩きに合わせる */
function footHome(s: HeronState, side: number, ahead: number): [number, number] {
  const cx = Math.cos(s.yaw)
  const sx = Math.sin(s.yaw)
  // 右 = (cos yaw, −sin yaw)、前 = (sin yaw, cos yaw)
  return [s.x + cx * 0.032 * side + sx * ahead, s.z - sx * 0.032 * side + cx * ahead]
}

export function placeFeet(s: HeronState, field: IslandField, reset: boolean): void {
  for (let i = 0; i < 2; i++) {
    const f = s.feet[i]
    if (reset) {
      const [x, z] = footHome(s, i === 0 ? -1 : 1, i === 0 ? 0.02 : -0.02)
      f.x = x
      f.z = z
    }
    f.y = field.meshHeightAt(f.x, f.z)
  }
}

function stepFeet(s: HeronState, field: IslandField, dt: number): void {
  const moving = s.speed > 0.02
  for (let i = 0; i < 2; i++) {
    const f = s.feet[i]
    if (f.swing >= 0) {
      f.swing = Math.min(1, f.swing + dt / Math.max(0.22, 0.42 - 0.4 * s.speed))
      const e = f.swing * f.swing * (3 - 2 * f.swing)
      f.x = f.sx + (f.ex - f.sx) * e
      f.z = f.sz + (f.ez - f.sz) * e
      f.y = field.meshHeightAt(f.x, f.z) + 0.05 * Math.sin(Math.PI * f.swing)
      if (f.swing >= 1) {
        f.swing = -1
        f.y = field.meshHeightAt(f.x, f.z)
      }
    }
  }
  const other = (i: number) => s.feet[1 - i]
  for (let n = 0; n < 2; n++) {
    const i = (s.nextFoot + n) % 2
    const f = s.feet[i]
    if (f.swing >= 0 || other(i).swing >= 0) continue
    const side = i === 0 ? -1 : 1
    const [hx, hz] = footHome(s, side, 0)
    const off = Math.hypot(f.x - hx, f.z - hz)
    const trig = moving ? 0.07 : 0.045
    if (off > trig) {
      const ahead = moving ? Math.min(0.11, 0.05 + s.speed * 0.3) : 0
      const [ex, ez] = footHome(s, side, ahead)
      f.sx = f.x
      f.sz = f.z
      f.ex = ex
      f.ez = ez
      f.swing = 0
      s.nextFoot = 1 - i
      break
    }
  }
}

// ---------------------------------------------------------------- 骨

const bx = new Vector3()
const by = new Vector3()
const bz = new Vector3()
const bp = new Vector3()
const tA = new Vector3()
const tB = new Vector3()
const tC = new Vector3()
const tX = new Vector3()
const tY = new Vector3()
const tZ = new Vector3()
const tP = new Vector3()
const up = new Vector3(0, 1, 0)
const tHF = new Vector3()

function local(out: Vector3, x: number, y: number, z: number): Vector3 {
  return out.set(bp.x + bx.x * x + by.x * y + bz.x * z, bp.y + bx.y * x + by.y * y + bz.y * z, bp.z + bx.z * x + by.z * y + bz.z * z)
}

export function poseBones(s: HeronState, field: IslandField, bones: Matrix4[]): void {
  const flying = s.st === H.Fly
  const [a0, a1, a2, headDown, pitch, crouch] = s.pose
  const gy = flying ? field.meshHeightAt(s.x, s.z) : (s.feet[0].y + s.feet[1].y) * 0.5
  const fy = Math.sin(s.yaw)
  const fz = Math.cos(s.yaw)
  // 体: 前上がり pitch
  const pitchUse = flying ? 0.05 + (s.u > 0.86 ? 0.5 * ((s.u - 0.86) / 0.14) : 0) : pitch
  bz.set(fy * Math.cos(pitchUse), Math.sin(pitchUse), fz * Math.cos(pitchUse))
  bx.set(Math.cos(s.yaw), 0, -Math.sin(s.yaw))
  by.crossVectors(bz, bx).normalize()
  const bodyH = 0.205 - 0.045 * crouch
  bp.set(s.x, (flying ? Math.max(gy, 0) + 0.2 + s.airY : gy + bodyH) + (flying ? 0.03 * Math.sin(s.flap * Math.PI * 2) : 0), s.z)
  boneMatrix(bones[0], bx, by, bz, bp)
  // 首: 体の上と前の面の中で、垂直からの角（累積）
  const hf = tHF.set(fy, 0, fz)
  local(tP, HERON_DIM.neckBase[0], HERON_DIM.neckBase[1], HERON_DIM.neckBase[2])
  let acc = 0
  const angs = [a0, a1, a2]
  for (let i = 0; i < 3; i++) {
    acc = i === 0 ? angs[0] : angs[i]
    tY.copy(up).multiplyScalar(Math.cos(acc)).addScaledVector(hf, Math.sin(acc)).normalize()
    tX.copy(bx)
    tZ.crossVectors(tX, tY).normalize()
    boneMatrix(bones[1 + i], tX, tY, tZ, tP)
    tP.addScaledVector(tY, HERON_DIM.neckLen[i])
  }
  // 頭: 前を向き、headDown だけ下へ
  tZ.copy(hf).multiplyScalar(Math.cos(headDown)).addScaledVector(up, -Math.sin(headDown)).normalize()
  tX.copy(bx)
  tY.crossVectors(tZ, tX).normalize()
  boneMatrix(bones[4], tX, tY, tZ, tP)
  // 脚
  for (let side = 0; side < 2; side++) {
    const sx = side === 0 ? -1 : 1
    local(tA, HERON_DIM.hip[0] * sx, HERON_DIM.hip[1], HERON_DIM.hip[2])
    const f = s.feet[side]
    if (flying) {
      // 後ろへ伸ばす（着地の前は前へ）
      const land = s.u > 0.84 ? (s.u - 0.84) / 0.16 : 0
      tC.copy(tA).addScaledVector(bz, -0.17 * (1 - land) + 0.05 * land).addScaledVector(by, -0.06 - 0.12 * land)
    } else tC.set(f.x, f.y + 0.003, f.z)
    // かかと（跗関節）は後ろへ曲がる
    const L1 = HERON_DIM.tibia
    const L2 = HERON_DIM.tarsus
    tX.subVectors(tC, tA)
    let d = tX.length()
    if (d > (L1 + L2) * 0.998) {
      tX.multiplyScalar(((L1 + L2) * 0.998) / d)
      tC.copy(tA).add(tX)
      d = (L1 + L2) * 0.998
    }
    tX.normalize()
    const a = (L1 * L1 + d * d - L2 * L2) / (2 * d)
    const h = Math.sqrt(Math.max(0, L1 * L1 - a * a))
    tY.copy(bz).multiplyScalar(-1).addScaledVector(tX, bz.dot(tX))
    if (tY.lengthSq() < 1e-8) tY.copy(by)
    tY.normalize()
    tB.copy(tA).addScaledVector(tX, a).addScaledVector(tY, h)
    // 脛: 局所の −Y が付け根 → かかと
    tY.subVectors(tA, tB).normalize()
    tX.copy(bx)
    tZ.crossVectors(tX, tY).normalize()
    tX.crossVectors(tY, tZ).normalize()
    boneMatrix(bones[5 + side * 3], tX, tY, tZ, tA)
    tY.subVectors(tB, tC).normalize()
    tZ.crossVectors(bx, tY).normalize()
    tX.crossVectors(tY, tZ).normalize()
    boneMatrix(bones[6 + side * 3], tX, tY, tZ, tB)
    // 足（地面の上、向きは体）
    if (flying) {
      tZ.copy(bz).multiplyScalar(-1)
      tY.copy(by)
    } else {
      field.meshNormalAt(tC.x, tC.z, tY)
      tZ.copy(hf).addScaledVector(tY, -hf.dot(tY)).normalize()
    }
    tX.crossVectors(tY, tZ).normalize()
    tP.copy(tC)
    if (!flying) tP.y = f.y
    boneMatrix(bones[7 + side * 3], tX, tY, tZ, tP)
  }
  // 翼
  for (let side = 0; side < 2; side++) {
    const sx = side === 0 ? -1 : 1
    const bi = side === 0 ? 11 : 13
    if (!flying || s.u > 0.97) {
      // 畳んだ翼: 体の横に沿って後ろへ（前縁が上）
      local(tA, 0.046 * sx, 0.032, 0.05)
      tC.copy(bz).multiplyScalar(-1).addScaledVector(by, -0.12).addScaledVector(bx, -0.08 * sx).normalize()
      // 右の翼は局所 +X が外（後ろ）、左は局所 −X が外 → +X は前
      tX.copy(tC).multiplyScalar(sx)
      tZ.copy(by).addScaledVector(tX, -by.dot(tX)).normalize()
      tY.crossVectors(tZ, tX).normalize()
      boneMatrix(bones[bi], tX, tY, tZ, tA, 0.5, 1, 0.42)
      tP.copy(tA).addScaledVector(tC, HERON_DIM.innerSpan * 0.5)
      tC.copy(bz).multiplyScalar(-1).addScaledVector(by, 0.04).addScaledVector(bx, 0.04 * sx).normalize()
      tX.copy(tC).multiplyScalar(sx)
      tZ.copy(by).addScaledVector(tX, -by.dot(tX)).normalize()
      tY.crossVectors(tZ, tX).normalize()
      boneMatrix(bones[bi + 1], tX, tY, tZ, tP, 0.42, 1, 0.4)
    } else {
      const ph = s.flap * Math.PI * 2
      const glide = s.u >= 0.62 && s.u < 0.86
      const th = glide ? 0.08 : 0.55 * Math.sin(ph)
      const tho = glide ? -0.05 : 0.45 * Math.sin(ph - 0.7)
      local(tA, 0.04 * sx, 0.035, 0.055)
      // 外へ伸びる向き
      tC.copy(bx).multiplyScalar(sx * Math.cos(th)).addScaledVector(by, Math.sin(th)).normalize()
      tX.copy(tC).multiplyScalar(sx)
      tZ.copy(bz).addScaledVector(tX, -bz.dot(tX)).normalize()
      tY.crossVectors(tZ, tX).normalize()
      boneMatrix(bones[bi], tX, tY, tZ, tA)
      tP.copy(tA).addScaledVector(tC, HERON_DIM.innerSpan)
      tC.copy(bx).multiplyScalar(sx * Math.cos(th + tho)).addScaledVector(by, Math.sin(th + tho)).addScaledVector(bz, -0.15).normalize()
      tX.copy(tC).multiplyScalar(sx)
      tZ.copy(bz).addScaledVector(tX, -bz.dot(tX)).normalize()
      tY.crossVectors(tZ, tX).normalize()
      boneMatrix(bones[bi + 1], tX, tY, tZ, tP)
    }
  }
}

/** 初期状態: 30 s の格子の時刻 T0 から t まで（最大 60 s）進める */
export function warmHeron(plan: FaunaPlan, field: IslandField, t: number, threats: Threat[]): HeronState {
  const t0 = warmStart(t)
  const s = initHeron(plan, t0)
  const [bx0, bz0] = bandPoint(field, s.x, s.z, t0)
  s.x = bx0
  s.z = bz0
  placeFeet(s, field, true)
  const h = 1 / 15
  const span = Math.max(0, Math.min(t - t0, 60))
  const start = t - span
  const n = Math.floor(span / h)
  for (let i = 0; i < n; i++) stepHeron(s, h, field, start + i * h, threats)
  const rest = span - n * h
  if (rest > 1e-6) stepHeron(s, rest, field, t, threats)
  return s
}
