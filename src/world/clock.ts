/**
 * 1 つの時計（Spec §0 の 3・§4.2・§4.6）。動くものはすべてここから作る。
 *
 * - abs はサーバー時刻（秒、倍精度、丸めない）。float32 の uniform へ生の値を入れない。
 * - シェーダーは uTime（abs mod 3600）と uSwTime（abs mod 480）だけを使う。正弦の角振動数は quantizeOmega で丸める。
 * - 平行移動の量は CPU で scrollOf を求めて uniform で渡し、シェーダーで uTime に速さを掛けない。
 */
import { useThree } from '@react-three/fiber'
import { useServerClock } from '@xrift/world-components'
import { useLayoutEffect, useRef } from 'react'
import { SWASH, TIME_WRAP } from './constants'
import { debugHooks } from './debug'
import { useSafeFrame } from './safeFrame'
import { GLOBAL_UNIFORMS, resetTimeUniforms } from './uniforms'
import { windOffset } from './wind'

export interface WorldTime {
  /** サーバー時刻（秒、倍精度、丸めない）。CPU の計算はこれを使う */
  abs: number
  /** 前フレームからの経過（秒）。0〜0.1 に制限。時刻を止めたプレビューでは 0 */
  dt: number
  /** abs mod TIME_WRAP。シェーダーの uTime */
  wrapped: number
  /** abs mod SWASH.CYCLE（480）。uSwTime */
  swash: number
  frame: number
}

const t: WorldTime = { abs: 0, dt: 0, wrapped: 0, swash: 0, frame: 0 }

/** モジュールに 1 つ。ClockDriver が毎フレーム書く */
export const worldTime: Readonly<WorldTime> = t

const TAU = Math.PI * 2

function posMod(a: number, m: number): number {
  const r = a % m
  return r < 0 ? r + m : r
}

function writeTime(abs: number, first: boolean): void {
  t.dt = first || debugHooks.frozen ? 0 : Math.min(0.1, Math.max(0, abs - t.abs))
  t.abs = abs
  t.wrapped = posMod(abs, TIME_WRAP)
  t.swash = posMod(abs, SWASH.CYCLE)
  GLOBAL_UNIFORMS.uTime.value = t.wrapped
  GLOBAL_UNIFORMS.uSwTime.value = t.swash
  const w = windOffset(abs)
  GLOBAL_UNIFORMS.uWindOffset.value.set(w[0], w[1])
}

/** World の最初の子。useSafeFrame('clock', cb, -10) で、ほかの毎フレームの処理より先に時刻を書く */
export function ClockDriver(): null {
  const { now } = useServerClock()
  const gl = useThree((s) => s.gl)
  const nowRef = useRef(now)
  nowRef.current = now
  const started = useRef(false)

  // マウントの時点で時刻を入れておく（ほかの部品のマウント時の計算が正しい時刻を見るように）
  useLayoutEffect(() => {
    writeTime(nowRef.current() / 1000, true)
    started.current = true
    return () => {
      started.current = false
      t.frame = 0
      resetTimeUniforms()
    }
  }, [])

  useSafeFrame(
    'clock',
    () => {
      if (debugHooks.stats) gl.info.reset()
      writeTime(nowRef.current() / 1000, !started.current)
      started.current = true
      t.frame++
    },
    -10,
  )
  return null
}

/** 周期 period（既定 3600 s）で継ぎ目が出ない角振動数に丸める */
export function quantizeOmega(omega: number, period: number = TIME_WRAP): number {
  return (Math.max(1, Math.round((omega * period) / TAU)) * TAU) / period
}

/** (ω t + φ) mod 2π を倍精度で */
export function phaseOf(omega: number, phi: number, tAbs: number): number {
  return posMod(omega * tAbs + phi, TAU)
}

/** (speed·t) mod repeat を倍精度で */
export function scrollOf(speed: number, repeat: number, tAbs: number): number {
  return posMod(speed * tAbs, repeat)
}
