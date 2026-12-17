/**
 * カニのふるまい（Spec §5.F）。端末ごとに独立して worldTime.dt で進める（同期しない）。
 *
 * 決定的な初期状態: マウントの時点で、30 s の格子の時刻 T0 = floor(abs / 30)·30 − 20 から abs まで、
 * 固定の 1/15 s の刻みで同じふるまいを進めてから表示する（乱数は stream(SEED, 'crabs/sim/…/T0')）。
 * 時刻を止めたプレビュー（dt = 0）ではこの姿のまま（t と t + 1.5 は同じ T0 から続く 2 つの姿になる）。
 *
 * スナガニ: 休む（2〜8 s、はさみで食べる）→ 0.3〜1.2 m を 0.15〜0.35 m/s で歩く（主に汀線に沿う、巣穴から 1.6 m 以内）。
 *   6 m 以内の脅威で 0.3〜0.8 s 止まり（目を立て、体を 5 mm 上げる）、3.5 m（2 m/s より速い脅威は 5 m）以内で逃げる:
 *   横向きに 1.2〜2.0 m/s（加速 12 m/s²）、向きは sign(dot(away, right))、0.3〜0.7 s ごとに ±25° のジグザグ。
 *   4 m 以内の自分の巣穴へ駆け込み、0.25 s で沈み、8〜25 s 隠れ、目だけを 1〜3 s 出し、5 m 以内に脅威が無ければ出る。
 *   巣穴が無ければ 7 m 離れるまで走り、60 % は 2〜6 s 止まる。
 *   遡上: 覆われる時刻を先読みし（swashGuard）、safeH の下にいれば斜面を上る（間に合わない近さなら 0.6〜1.0、
 *   ぎりぎりなら 1.5 m/s）。ときどき引き波の水際まで降りて鰓を濡らし、次の波の前に戻る。
 * オカヤドカリ: 2〜6 cm/s、1〜1.5 Hz。脅威 1.5 m（1 m/s より速く近づくなら 3 m）以内で 0.15 s で引っ込み、30〜70° 倒れる。
 *   6〜20 s 後に触角と目 → 脚 → 0.5 s で起き上がる。
 * イワガニ: 岬の点の間を 0.2〜0.5 m 跳び移る。3 m 以内の脅威で横へ走って逃げる。遡上の見張りはスナガニと同じ。
 */
import { Vector3 } from 'three'
import { SEED } from '../../world/constants'
import type { IslandField } from '../../world/islandField'
import { HERMIT_CENTER, type FaunaPlan } from '../../world/layout/fauna'
import { randRange, stream, type Rng } from '../../world/rng'
import { GHOST, HERMIT, ROCK, type SpeciesDef } from './species'
import { makeSwashInfo, swashInfo, type SwashInfo } from './swashGuard'

/** 状態 */
export const S = {
  Idle: 0,
  Wander: 1,
  Alert: 2,
  Wary: 3,
  Flee: 4,
  ToBurrow: 5,
  Sink: 6,
  Hidden: 7,
  Peek: 8,
  Emerge: 9,
  Freeze: 10,
  Swash: 11,
  Gill: 12,
  GillDip: 13,
  GillBack: 14,
  Hop: 15,
  Retract: 16,
  Tipped: 17,
  HEmerge: 18,
  Feed: 19,
} as const

export interface Threat {
  x: number
  z: number
  /** 速さ（m/s） */
  vx: number
  vz: number
}

export interface Crab {
  i: number
  sp: SpeciesDef
  /** 個体の大きさ / 種の基準の大きさ */
  k: number
  x: number
  z: number
  yaw: number
  yawTarget: number
  vx: number
  vz: number
  speed: number
  st: number
  t: number
  tx: number
  tz: number
  vDes: number
  accel: number
  turnRate: number
  zig: number
  zigT: number
  side: number
  gait: number
  eyeUp: number
  lift: number
  sink: number
  sinkTarget: number
  feed: number
  feedPhase: number
  twitchT: number
  homeX: number
  homeZ: number
  burrowR: number
  major: 1 | -1
  rng: Rng
  wet: number
  gillT: number
  gx0: number
  gz0: number
  calmT: number
  sw: SwashInfo
  // ヤドカリ
  shellH: number
  shell: number
  legHue: number
  feeder: boolean
  retractEyes: number
  retractLegs: number
  tip: number
  tipTarget: number
  tipSide: number
  emergeT: number
  ant: number
  // イワガニ
  points: Array<[number, number]>
  pi: number
  hx0: number
  hz0: number
  hx1: number
  hz1: number
  hopDur: number
  hopU: number
  air: number
  /** 今の地面の高さ（meshHeightAt） */
  gy: number
}

export interface SimEnv {
  field: IslandField
  /** 世界時刻（秒） */
  t: number
  threats: Threat[]
  /** 巣穴（x, z, owner） */
  burrows: FaunaPlan['burrows']
}

const tmpN = new Vector3()

function angDiff(a: number, b: number): number {
  let d = b - a
  while (d > Math.PI) d -= 2 * Math.PI
  while (d < -Math.PI) d += 2 * Math.PI
  return d
}

function approach(v: number, target: number, rate: number, dt: number): number {
  const d = target - v
  const m = rate * dt
  return Math.abs(d) <= m ? target : v + Math.sign(d) * m
}

function makeCrab(i: number, sp: SpeciesDef, x: number, z: number, yaw: number, size: number, rng: Rng): Crab {
  return {
    i,
    sp,
    k: size / sp.ref,
    x,
    z,
    yaw,
    yawTarget: yaw,
    vx: 0,
    vz: 0,
    speed: 0,
    st: S.Idle,
    t: randRange(rng, 0.5, 4),
    tx: x,
    tz: z,
    vDes: 0,
    accel: 2,
    turnRate: 2.5,
    zig: 0,
    zigT: 0,
    side: rng() < 0.5 ? 1 : -1,
    gait: rng(),
    eyeUp: 0,
    lift: 0,
    sink: 0,
    sinkTarget: 0,
    feed: 0,
    feedPhase: rng(),
    twitchT: randRange(rng, 0.5, 2),
    homeX: x,
    homeZ: z,
    burrowR: 0.022,
    major: 1,
    rng,
    wet: 0,
    gillT: randRange(rng, 20, 120),
    gx0: x,
    gz0: z,
    calmT: 0,
    sw: makeSwashInfo(),
    shellH: 0.036,
    shell: 0,
    legHue: 0,
    feeder: false,
    retractEyes: 0,
    retractLegs: 0,
    tip: 0,
    tipTarget: 0,
    tipSide: 1,
    emergeT: 0,
    ant: rng(),
    points: [],
    pi: 0,
    hx0: x,
    hz0: z,
    hx1: x,
    hz1: z,
    hopDur: 0.3,
    hopU: 1,
    air: 0,
    gy: 0,
  }
}

export interface CrabSet {
  ghosts: Crab[]
  hermits: Crab[]
  rocks: Crab[]
  all: Crab[]
  plan: FaunaPlan
}

export function warmStart(t: number): number {
  if (!Number.isFinite(t)) return 0
  return Math.floor(t / 30) * 30 - 20
}

export function makeCrabs(plan: FaunaPlan, t0: number): CrabSet {
  const ghosts: Crab[] = []
  const hermits: Crab[] = []
  const rocks: Crab[] = []
  plan.ghosts.forEach((g, i) => {
    const c = makeCrab(i, GHOST, g.x, g.z, g.yaw, g.width, stream(SEED, `crabs/sim/ghost/${i}/${t0}`))
    const b = plan.burrows[g.burrow]
    c.homeX = b.x
    c.homeZ = b.z
    c.burrowR = b.r
    c.major = g.major
    ghosts.push(c)
  })
  plan.hermits.forEach((h, i) => {
    const c = makeCrab(i, HERMIT, h.x, h.z, h.yaw, h.shellH, stream(SEED, `crabs/sim/hermit/${i}/${t0}`))
    c.shellH = h.shellH
    c.shell = h.shell
    c.legHue = h.legHue
    c.feeder = h.feeding
    c.major = -1
    c.st = h.feeding ? S.Feed : S.Wander
    c.t = randRange(c.rng, 1, 6)
    c.homeX = HERMIT_CENTER[0]
    c.homeZ = HERMIT_CENTER[1]
    hermits.push(c)
  })
  plan.rockCrabs.forEach((r, i) => {
    const [x, z] = r.points[0]
    const c = makeCrab(i, ROCK, x, z, 0, r.width, stream(SEED, `crabs/sim/rock/${i}/${t0}`))
    c.yaw = randRange(c.rng, -Math.PI, Math.PI)
    c.yawTarget = c.yaw
    c.points = r.points
    rocks.push(c)
  })
  return { ghosts, hermits, rocks, all: [...ghosts, ...hermits, ...rocks], plan }
}

// ---------------------------------------------------------------- 共通

interface Near {
  d: number
  x: number
  z: number
  speed: number
  closing: number
}
const near: Near = { d: Infinity, x: 0, z: 0, speed: 0, closing: 0 }

function nearestThreat(c: Crab, threats: Threat[]): Near {
  near.d = Infinity
  near.speed = 0
  near.closing = 0
  for (const th of threats) {
    const dx = c.x - th.x
    const dz = c.z - th.z
    const d = Math.hypot(dx, dz)
    if (d < near.d) {
      near.d = d
      near.x = th.x
      near.z = th.z
      near.speed = Math.hypot(th.vx, th.vz)
      near.closing = d > 1e-3 ? (th.vx * dx + th.vz * dz) / d : 0
    }
  }
  return near
}

/** 下り（海）の向きと勾配 */
function downhill(field: IslandField, x: number, z: number): { dx: number; dz: number; slope: number } {
  field.meshNormalAt(x, z, tmpN)
  const h = Math.hypot(tmpN.x, tmpN.z)
  if (h < 1e-5) return { dx: 0, dz: -1, slope: 0 }
  return { dx: tmpN.x / h, dz: tmpN.z / h, slope: h / Math.max(0.2, tmpN.y) }
}

/** 体の横（±右）を動く向きへ合わせる向き（スナガニ・イワガニ） */
function sidewaysYaw(c: Crab, mx: number, mz: number): number {
  const yr = Math.atan2(-mz, mx) // 右が動く向き
  const yl = Math.atan2(mz, -mx) // 左が動く向き
  return Math.abs(angDiff(c.yaw, yr)) <= Math.abs(angDiff(c.yaw, yl)) ? yr : yl
}

function move(c: Crab, dt: number, dirx: number, dirz: number): void {
  const vdx = dirx * c.vDes
  const vdz = dirz * c.vDes
  let dvx = vdx - c.vx
  let dvz = vdz - c.vz
  const dl = Math.hypot(dvx, dvz)
  const m = c.accel * dt
  if (dl > m) {
    dvx *= m / dl
    dvz *= m / dl
  }
  c.vx += dvx
  c.vz += dvz
  c.x += c.vx * dt
  c.z += c.vz * dt
  c.speed = Math.hypot(c.vx, c.vz)
}

function turn(c: Crab, dt: number): void {
  const d = angDiff(c.yaw, c.yawTarget)
  const m = c.turnRate * dt
  c.yaw += Math.abs(d) <= m ? d : Math.sign(d) * m
}

/** 歩調（f = clamp(2 + 5·speed, 2, 9) Hz） */
function advanceGait(c: Crab, dt: number, hermit: boolean): void {
  const f = hermit ? 1 + 10 * c.speed : Math.min(9, Math.max(2, 2 + 5 * c.speed))
  const act = Math.min(1, c.speed / 0.02)
  c.gait = (c.gait + f * dt * act) % 1
}

function toward(c: Crab, x: number, z: number): { dx: number; dz: number; d: number } {
  const dx = x - c.x
  const dz = z - c.z
  const d = Math.hypot(dx, dz)
  return d > 1e-6 ? { dx: dx / d, dz: dz / d, d } : { dx: 0, dz: 0, d: 0 }
}

// ---------------------------------------------------------------- スナガニ

const GHOST_TETHER = 1.6

function ghostSafeTarget(c: Crab, env: SimEnv, x: number, z: number): boolean {
  const s = swashInfo(env.field, x, z, env.t, scratchSw)
  if (s.H < s.safeHFar + 0.02) return false
  const d = env.field.shoreParam(x, z)
  if (d > 12.5) return false
  return Math.hypot(x - c.homeX, z - c.homeZ) < GHOST_TETHER
}
const scratchSw = makeSwashInfo()

function startFlee(c: Crab, th: Near): void {
  const r = c.rng
  c.vDes = randRange(r, 1.2, 2.0)
  c.accel = 12
  c.turnRate = 7
  c.feed = 0
  // 自分の巣穴が 4 m 以内で、脅威の側へ向かわないなら駆け込む
  const bd = Math.hypot(c.homeX - c.x, c.homeZ - c.z)
  const btd = Math.hypot(c.homeX - th.x, c.homeZ - th.z)
  if (bd < 4 && (btd > 0.9 || btd > th.d)) {
    c.st = S.ToBurrow
    c.tx = c.homeX
    c.tz = c.homeZ
    return
  }
  c.st = S.Flee
  c.zig = 0
  c.zigT = 0
  // 横向きに走る: 右の向きと離れる向きの内積の符号
  const ax = c.x - th.x
  const az = c.z - th.z
  const rx = Math.cos(c.yaw)
  const rz = -Math.sin(c.yaw)
  c.side = ax * rx + az * rz >= 0 ? 1 : -1
}

function stepGhost(c: Crab, dt: number, env: SimEnv): void {
  const r = c.rng
  const field = env.field
  const sw = swashInfo(field, c.x, c.z, env.t, c.sw)
  const th = nearestThreat(c, env.threats)
  const under = c.st === S.Sink || c.st === S.Hidden || c.st === S.Peek
  const fleeR = th.speed > 2 ? 5 : 3.5
  c.t -= dt
  c.wet = Math.max(0, c.wet - dt / 60)
  c.gillT -= dt

  if (!under && c.st !== S.Emerge) {
    // 遡上（先読み）
    if (sw.H < sw.safeH && c.st !== S.Swash && c.st !== S.Gill && c.st !== S.GillDip && c.st !== S.GillBack && c.st !== S.ToBurrow) {
      c.st = S.Swash
    }
    if ((c.st === S.Gill || c.st === S.GillDip) && sw.tCover < 1.8) c.st = S.GillBack
    // 脅威
    if (c.st !== S.Flee && c.st !== S.ToBurrow && th.d < fleeR) startFlee(c, th)
    else if (th.d < 6 && (c.st === S.Idle || c.st === S.Wander || c.st === S.Gill || c.st === S.Freeze)) {
      c.st = S.Alert
      c.t = randRange(r, 0.3, 0.8)
    }
  }

  let dirx = 0
  let dirz = 0
  let eyeT = 0
  let liftT = 0
  let feedT = 0
  c.sinkTarget = 0
  switch (c.st) {
    case S.Idle: {
      c.vDes = 0
      c.accel = 3
      c.turnRate = 2.5
      feedT = 1
      c.twitchT -= dt
      if (c.twitchT <= 0) {
        c.twitchT = randRange(r, 0.5, 2)
        c.yawTarget = c.yaw + (r() < 0.5 ? -1 : 1) * 0.15
      }
      if (c.t <= 0) {
        // 鰓を濡らしに降りる
        if (c.gillT <= 0 && th.d > 8 && sw.falling && sw.tNext > 3.5) {
          const dh = downhill(field, c.x, c.z)
          const Ht = Math.max(sw.R, sw.safeH - 0.6) + 0.035
          const dist = Math.min(3.5, Math.max(0, (sw.H - Ht) / Math.max(0.03, dh.slope)))
          const tx = c.x + dh.dx * dist
          const tz = c.z + dh.dz * dist
          const st = swashInfo(field, tx, tz, env.t, scratchSw)
          if (dist > 0.3 && st.tCover > (2 * dist) / 0.9 + 1.2 && !st.covered) {
            c.st = S.Gill
            c.gx0 = c.x
            c.gz0 = c.z
            c.tx = tx
            c.tz = tz
            c.gillT = randRange(r, 60, 180)
            break
          }
          c.gillT = randRange(r, 5, 20)
        }
        // 歩く: 主に汀線に沿う
        const dh = downhill(field, c.x, c.z)
        for (let k = 0; k < 6; k++) {
          const along = (r() < 0.5 ? -1 : 1) * randRange(r, 0.3, 1.2)
          const across = randRange(r, -0.35, 0.35)
          let tx = c.x - dh.dz * along + dh.dx * across
          let tz = c.z + dh.dx * along + dh.dz * across
          // 巣穴から離れすぎたら巣穴へ寄せる
          const hd = Math.hypot(tx - c.homeX, tz - c.homeZ)
          if (hd > GHOST_TETHER) {
            tx = c.homeX + ((tx - c.homeX) / hd) * GHOST_TETHER * 0.8
            tz = c.homeZ + ((tz - c.homeZ) / hd) * GHOST_TETHER * 0.8
          }
          if (ghostSafeTarget(c, env, tx, tz)) {
            c.tx = tx
            c.tz = tz
            c.st = S.Wander
            c.vDes = randRange(r, 0.15, 0.35)
            break
          }
        }
        c.t = randRange(r, 2, 8)
      }
      break
    }
    case S.Wander: {
      c.accel = 2.5
      c.turnRate = 2.5
      const tw = toward(c, c.tx, c.tz)
      dirx = tw.dx
      dirz = tw.dz
      const dh = downhill(field, c.x, c.z)
      if (tw.d < 0.03 || c.t < -8) {
        c.st = S.Idle
        c.t = randRange(r, 2, 8)
      } else if (sw.H < sw.safeHFar && tw.dx * dh.dx + tw.dz * dh.dz > 0) {
        // 下りながら危ない高さに来たら止まる
        c.st = S.Idle
        c.t = randRange(r, 1, 3)
      }
      // 終点の近くでゆっくり
      c.vDes = Math.min(c.vDes, 0.08 + tw.d * 2)
      break
    }
    case S.Alert: {
      c.vDes = 0
      c.accel = 8
      eyeT = 1
      liftT = 0.005
      if (c.t <= 0) {
        c.st = S.Wary
        c.calmT = 0
      }
      break
    }
    case S.Wary: {
      eyeT = 1
      liftT = 0.005
      c.accel = 3
      c.turnRate = 3
      c.twitchT -= dt
      if (c.twitchT <= 0) {
        c.twitchT = randRange(r, 0.5, 2)
        c.yawTarget = c.yaw + (r() < 0.5 ? -1 : 1) * 0.15
      }
      // 近い脅威からゆっくり横へ離れる
      if (th.d < 5) {
        const ax = c.x - th.x
        const az = c.z - th.z
        const al = Math.hypot(ax, az) || 1
        dirx = ax / al
        dirz = az / al
        c.vDes = 0.12
        // 水の側へは行かない
        const dh = downhill(field, c.x, c.z)
        const dn = dirx * dh.dx + dirz * dh.dz
        if (dn > 0 && sw.H < sw.safeHFar + 0.05) {
          dirx -= dh.dx * dn
          dirz -= dh.dz * dn
        }
      } else c.vDes = 0
      if (th.d > 7) c.calmT += dt
      else c.calmT = 0
      if (c.calmT > 2) {
        c.st = S.Idle
        c.t = randRange(r, 1, 4)
      }
      break
    }
    case S.Flee: {
      eyeT = 1
      c.zigT -= dt
      if (c.zigT <= 0) {
        c.zigT = randRange(r, 0.3, 0.7)
        c.zig = (c.zig > 0 ? -1 : 1) * (25 * Math.PI) / 180
      }
      // 離れる向きと体の横を混ぜ、ジグザグで回す
      const ax = c.x - th.x
      const az = c.z - th.z
      const al = Math.hypot(ax, az) || 1
      const rx = Math.cos(c.yaw) * c.side
      const rz = -Math.sin(c.yaw) * c.side
      let mx = rx + ax / al
      let mz = rz + az / al
      const ml = Math.hypot(mx, mz) || 1
      mx /= ml
      mz /= ml
      const cz = Math.cos(c.zig)
      const sz = Math.sin(c.zig)
      dirx = mx * cz - mz * sz
      dirz = mx * sz + mz * cz
      // 水へは走り込まない
      const dh = downhill(field, c.x, c.z)
      const dn = dirx * dh.dx + dirz * dh.dz
      if (dn > 0 && sw.H < sw.safeHFar + 0.08) {
        dirx -= dh.dx * dn * 1.2
        dirz -= dh.dz * dn * 1.2
        const l = Math.hypot(dirx, dirz) || 1
        dirx /= l
        dirz /= l
      }
      if (th.d > 7) {
        c.feed = 0
        if (r() < 0.6) {
          c.st = S.Freeze
          c.t = randRange(r, 2, 6)
        } else {
          c.st = S.Wary
          c.calmT = 0
        }
      }
      break
    }
    case S.ToBurrow: {
      eyeT = 1
      const tw = toward(c, c.tx, c.tz)
      dirx = tw.dx
      dirz = tw.dz
      // 巣穴の手前で減速して止まる
      c.vDes = Math.max(0.3, Math.min(c.vDes, tw.d * 6))
      if (tw.d < 0.035) {
        c.st = S.Sink
        c.t = 0.25
        c.vx = 0
        c.vz = 0
        c.x = c.tx
        c.z = c.tz
      }
      break
    }
    case S.Sink: {
      c.vDes = 0
      c.vx = 0
      c.vz = 0
      eyeT = 1
      c.sinkTarget = 1
      c.sink = Math.min(1, c.sink + dt / 0.25)
      if (c.t <= 0) {
        c.sink = 1
        c.st = S.Hidden
        c.t = randRange(r, 8, 25)
      }
      break
    }
    case S.Hidden: {
      c.sink = 1
      c.sinkTarget = 1
      if (c.t <= 0) {
        c.st = S.Peek
        c.t = randRange(r, 1, 3)
      }
      break
    }
    case S.Peek: {
      eyeT = 1
      c.sinkTarget = 0.86
      c.sink = approach(c.sink, 0.86, 1.5, dt)
      if (th.d < 5) {
        c.st = S.Hidden
        c.t = randRange(r, 8, 25)
      } else if (c.t <= 0) {
        c.st = S.Emerge
        c.t = 0.6
      }
      break
    }
    case S.Emerge: {
      eyeT = 1
      liftT = 0.004
      c.sink = approach(c.sink, 0, 1 / 0.5, dt)
      if (c.t <= 0 && c.sink <= 0) {
        c.st = S.Wary
        c.calmT = 0
      }
      break
    }
    case S.Freeze: {
      c.vDes = 0
      c.accel = 10
      eyeT = 1
      liftT = 0.003
      if (c.t <= 0) {
        c.st = S.Idle
        c.t = randRange(r, 1, 3)
      }
      break
    }
    case S.Swash: {
      eyeT = 1
      c.turnRate = 5
      const dh = downhill(field, c.x, c.z)
      dirx = -dh.dx
      dirz = -dh.dz
      const need = sw.safeH + 0.012 - sw.H
      const dist = need / Math.max(0.03, dh.slope)
      const tNeed = dist / 0.8
      c.vDes = sw.tCover < tNeed + 0.4 ? 1.5 : sw.tCover < tNeed + 3 ? randRange(r, 0.6, 1.0) : 0.35
      c.accel = 8
      if (sw.H >= sw.safeH + 0.012) {
        c.st = S.Idle
        c.t = randRange(r, 1, 4)
      }
      break
    }
    case S.Gill: {
      eyeT = 1
      c.vDes = 0.9
      c.accel = 6
      c.turnRate = 5
      const tw = toward(c, c.tx, c.tz)
      dirx = tw.dx
      dirz = tw.dz
      if (tw.d < 0.05 || sw.H < sw.R + 0.03) {
        c.st = S.GillDip
        c.t = 0.4
        c.wet = 1
      }
      break
    }
    case S.GillDip: {
      eyeT = 1
      c.vDes = 0
      c.accel = 10
      if (c.t <= 0) c.st = S.GillBack
      break
    }
    case S.GillBack: {
      eyeT = 1
      c.vDes = 0.85
      c.accel = 8
      c.turnRate = 5
      const tw = toward(c, c.gx0, c.gz0)
      dirx = tw.dx
      dirz = tw.dz
      if (tw.d < 0.05) {
        c.st = S.Idle
        c.t = randRange(r, 2, 6)
      }
      break
    }
  }

  const underNow = c.st === S.Sink || c.st === S.Hidden || c.st === S.Peek
  if (!underNow) {
    move(c, dt, dirx, dirz)
    if (c.speed > 0.02) c.yawTarget = sidewaysYaw(c, c.vx / c.speed, c.vz / c.speed)
    turn(c, dt)
    advanceGait(c, dt, false)
  }
  c.eyeUp = approach(c.eyeUp, eyeT, 6, dt)
  c.lift = approach(c.lift, liftT, 0.05, dt)
  c.feed = approach(c.feed, c.speed < 0.03 ? feedT : 0, 3, dt)
  c.feedPhase = (c.feedPhase + dt * 1.5) % 1
}

// ---------------------------------------------------------------- オカヤドカリ

function stepHermit(c: Crab, dt: number, env: SimEnv): void {
  const r = c.rng
  const th = nearestThreat(c, env.threats)
  c.t -= dt
  c.ant = (c.ant + dt * randRange(r, 2, 4)) % 1
  const scared = th.d < 1.5 || (th.d < 3 && th.closing < -1)
  if (scared && c.st !== S.Retract && c.st !== S.Tipped) {
    c.st = S.Retract
    c.t = 0.15
    c.tipSide = r() < 0.5 ? -1 : 1
    c.tipTarget = (randRange(r, 30, 70) * Math.PI) / 180
    c.vDes = 0
    c.vx = 0
    c.vz = 0
  }
  let dirx = 0
  let dirz = 0
  let feedT = 0
  switch (c.st) {
    case S.Feed: {
      c.vDes = 0
      feedT = 1
      if (c.t <= 0) {
        // 実の周りで少し場所を変える
        const hx = c.homeX
        const hz = c.homeZ
        const a = Math.atan2(c.z - hz, c.x - hx) + randRange(r, -0.5, 0.5)
        const rr = Math.min(0.36, Math.max(0.2, Math.hypot(c.x - hx, c.z - hz) + randRange(r, -0.04, 0.04)))
        c.tx = hx + Math.cos(a) * rr
        c.tz = hz + Math.sin(a) * rr
        c.st = S.Wander
        c.vDes = randRange(r, 0.02, 0.04)
        c.t = 12
      }
      break
    }
    case S.Wander: {
      c.accel = 0.3
      c.turnRate = 0.8
      const tw = toward(c, c.tx, c.tz)
      dirx = tw.dx
      dirz = tw.dz
      c.vDes = Math.min(c.vDes, 0.01 + tw.d * 0.5)
      if (tw.d < 0.02 || c.t <= 0) {
        if (c.feeder) {
          c.st = S.Feed
          c.t = randRange(r, 6, 20)
          // 実を向く
          c.yawTarget = Math.atan2(c.homeX - c.x, c.homeZ - c.z)
        } else {
          // 次の行き先（植生の縁 d ∈ [12.5, 18]、中心から 5 m 以内）
          for (let k = 0; k < 8; k++) {
            const a = randRange(r, 0, Math.PI * 2)
            const rr = randRange(r, 0.3, 1.2)
            const tx = c.x + Math.cos(a) * rr
            const tz = c.z + Math.sin(a) * rr
            const d = env.field.shoreParam(tx, tz)
            if (d < 12.5 || d > 18 || Math.hypot(tx - c.homeX, tz - c.homeZ) > 5) continue
            c.tx = tx
            c.tz = tz
            break
          }
          c.vDes = randRange(r, 0.02, 0.06)
          c.t = randRange(r, 15, 40)
        }
      }
      break
    }
    case S.Retract: {
      c.retractEyes = Math.min(1, c.retractEyes + dt / 0.15)
      c.retractLegs = Math.min(1, c.retractLegs + dt / 0.15)
      c.tip = approach(c.tip, c.tipTarget, 5, dt)
      if (c.t <= 0) {
        c.st = S.Tipped
        c.t = randRange(r, 6, 20)
      }
      break
    }
    case S.Tipped: {
      c.retractEyes = 1
      c.retractLegs = 1
      c.tip = approach(c.tip, c.tipTarget, 5, dt)
      if (scared) c.t = Math.max(c.t, randRange(r, 6, 12))
      if (c.t <= 0) {
        c.st = S.HEmerge
        c.emergeT = 0
      }
      break
    }
    case S.HEmerge: {
      c.emergeT += dt
      // 触角と目 → 脚 → 0.5 s で起き上がる
      c.retractEyes = Math.max(0, 1 - c.emergeT / 0.6)
      c.retractLegs = Math.max(0, 1 - Math.max(0, c.emergeT - 0.8) / 0.6)
      if (c.emergeT > 1.5) c.tip = approach(c.tip, 0, c.tipTarget / 0.5, dt)
      if (c.emergeT > 2.1 && c.tip <= 0) {
        c.st = c.feeder ? S.Feed : S.Wander
        c.t = randRange(r, 3, 8)
        c.tx = c.x
        c.tz = c.z
      }
      break
    }
  }
  if (c.st === S.Wander || c.st === S.Feed) {
    move(c, dt, dirx, dirz)
    if (c.speed > 0.004) c.yawTarget = Math.atan2(c.vx, c.vz)
    turn(c, dt)
    advanceGait(c, dt, true)
  }
  c.feed = approach(c.feed, feedT, 2, dt)
  c.feedPhase = (c.feedPhase + dt * 1.0) % 1
}

// ---------------------------------------------------------------- イワガニ

function stepRock(c: Crab, dt: number, env: SimEnv): void {
  const r = c.rng
  const field = env.field
  const sw = swashInfo(field, c.x, c.z, env.t, c.sw)
  const th = nearestThreat(c, env.threats)
  c.t -= dt
  const wetLine = sw.E * 0.45 + 0.6
  c.wet = approach(c.wet, sw.H < wetLine ? 1 : 0, 0.05, dt)
  let dirx = 0
  let dirz = 0
  let feedT = 0
  const hopTo = (x: number, z: number) => {
    c.st = S.Hop
    c.hx0 = c.x
    c.hz0 = c.z
    c.hx1 = x
    c.hz1 = z
    const d = Math.hypot(x - c.x, z - c.z)
    c.hopDur = Math.max(0.16, d / 1.7)
    c.hopU = 0
    const m = toward(c, x, z)
    if (d > 1e-3) c.yawTarget = sidewaysYaw(c, m.dx, m.dz)
  }
  const safePoint = (minH: number, awayX?: number, awayZ?: number): [number, number] | null => {
    let best: [number, number] | null = null
    let bestS = -Infinity
    for (const p of c.points) {
      const dd = Math.hypot(p[0] - c.x, p[1] - c.z)
      if (dd < 0.05 || dd > 0.6) continue
      const s = swashInfo(field, p[0], p[1], env.t, scratchSw)
      if (s.H < minH) continue
      let score = s.H - Math.abs(dd - 0.35)
      if (awayX !== undefined && awayZ !== undefined) score += 3 * Math.hypot(p[0] - awayX, p[1] - awayZ)
      score += r() * 0.2
      if (score > bestS) {
        bestS = score
        best = p
      }
    }
    return best
  }
  if (c.st !== S.Hop && c.st !== S.Flee && th.d < 3) {
    const p = safePoint(sw.safeH, th.x, th.z)
    if (p) hopTo(p[0], p[1])
    else {
      c.st = S.Flee
      c.t = randRange(r, 0.8, 1.4)
      c.vDes = 1.4
      c.accel = 12
      c.turnRate = 7
      const ax = c.x - th.x
      const az = c.z - th.z
      const rx = Math.cos(c.yaw)
      const rz = -Math.sin(c.yaw)
      c.side = ax * rx + az * rz >= 0 ? 1 : -1
    }
  } else if (c.st !== S.Hop && sw.H < sw.safeH) {
    const p = safePoint(sw.safeH + 0.01)
    if (p) hopTo(p[0], p[1])
    else c.st = S.Swash
  }
  switch (c.st) {
    case S.Idle: {
      c.vDes = 0
      feedT = 1
      c.twitchT -= dt
      if (c.twitchT <= 0) {
        c.twitchT = randRange(r, 0.5, 2)
        c.yawTarget = c.yaw + (r() < 0.5 ? -1 : 1) * 0.15
      }
      if (c.t <= 0) {
        const p = safePoint(sw.safeHFar)
        if (p) hopTo(p[0], p[1])
        else c.t = randRange(r, 2, 5)
      }
      break
    }
    case S.Hop: {
      c.hopU = Math.min(1, c.hopU + dt / c.hopDur)
      const u = c.hopU
      const e = u * u * (3 - 2 * u)
      const nx = c.hx0 + (c.hx1 - c.hx0) * e
      const nz = c.hz0 + (c.hz1 - c.hz0) * e
      if (dt > 0) {
        c.vx = (nx - c.x) / dt
        c.vz = (nz - c.z) / dt
      }
      c.x = nx
      c.z = nz
      c.speed = Math.hypot(c.vx, c.vz)
      c.air = Math.sin(Math.PI * u) > 0.35 ? 1 : 0
      c.turnRate = 9
      turn(c, dt)
      if (u >= 1) {
        c.air = 0
        c.vx = 0
        c.vz = 0
        c.speed = 0
        c.st = S.Idle
        c.t = randRange(r, 3, 10)
      }
      break
    }
    case S.Flee: {
      const rx = Math.cos(c.yaw) * c.side
      const rz = -Math.sin(c.yaw) * c.side
      dirx = rx
      dirz = rz
      if (c.t <= 0) {
        c.st = S.Idle
        c.t = randRange(r, 2, 5)
      }
      break
    }
    case S.Swash: {
      const dh = downhill(field, c.x, c.z)
      dirx = -dh.dx
      dirz = -dh.dz
      c.vDes = 0.9
      c.accel = 8
      if (sw.H >= sw.safeH + 0.012) {
        c.st = S.Idle
        c.t = randRange(r, 1, 3)
      }
      break
    }
  }
  if (c.st !== S.Hop) {
    move(c, dt, dirx, dirz)
    if (c.speed > 0.02) c.yawTarget = sidewaysYaw(c, c.vx / c.speed, c.vz / c.speed)
    turn(c, dt)
  }
  advanceGait(c, dt, false)
  c.feed = approach(c.feed, c.speed < 0.03 ? feedT : 0, 3, dt)
  c.feedPhase = (c.feedPhase + dt * 1.5) % 1
  c.eyeUp = approach(c.eyeUp, th.d < 6 ? 1 : 0.4, 6, dt)
}

export function stepCrab(c: Crab, dt: number, env: SimEnv): void {
  if (dt <= 0) return
  if (c.sp.kind === 0) stepGhost(c, dt, env)
  else if (c.sp.kind === 1) stepHermit(c, dt, env)
  else stepRock(c, dt, env)
}

/** T0 から t まで固定の刻みで進める（決定的な初期状態） */
export function warmUp(set: CrabSet, env: SimEnv, t0: number, t: number): void {
  const h = 1 / 15
  // 時刻が飛んでいても 60 s より前からは進めない
  const span = Math.max(0, Math.min(t - t0, 60))
  const start = t - span
  const n = Math.floor(span / h)
  for (let s = 0; s < n; s++) {
    env.t = start + s * h
    for (const c of set.all) stepCrab(c, h, env)
  }
  const rest = span - n * h
  env.t = t
  if (rest > 1e-6) for (const c of set.all) stepCrab(c, rest, env)
}
