/**
 * 音の層に使うノイズのバッファ（Spec §5.I）。文脈ごとに 1 回だけ作って共有する。
 *
 * - pink: Kellet の係数のピンクノイズ、6 s ステレオ。ループの継ぎ目は末尾を先頭へ重ねて消す。
 * - white: ホワイトノイズ、4 s モノ（高域の層と振幅変調に使う）。
 */
import { SEED } from '../../world/constants'
import { stream } from '../../world/rng'

export interface NoiseBuffers {
  pink: AudioBuffer
  white: AudioBuffer
}

const cache = new WeakMap<BaseAudioContext, NoiseBuffers>()

const PINK_SECONDS = 6
const WHITE_SECONDS = 4
/** ループの継ぎ目を重ねる長さ（s） */
const FADE_SECONDS = 0.25

function pinkChannel(len: number, fade: number, rnd: () => number): Float32Array<ArrayBuffer> {
  const total = len + fade
  const raw = new Float32Array(total)
  let b0 = 0
  let b1 = 0
  let b2 = 0
  let b3 = 0
  let b4 = 0
  let b5 = 0
  let b6 = 0
  for (let i = 0; i < total; i++) {
    const w = rnd() * 2 - 1
    b0 = 0.99886 * b0 + w * 0.0555179
    b1 = 0.99332 * b1 + w * 0.0750759
    b2 = 0.969 * b2 + w * 0.153852
    b3 = 0.8665 * b3 + w * 0.3104856
    b4 = 0.55 * b4 + w * 0.5329522
    b5 = -0.7616 * b5 - w * 0.016898
    raw[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11
    b6 = w * 0.115926
  }
  const out = new Float32Array(len)
  out.set(raw.subarray(0, len))
  // 先頭 fade サンプルに、len 以降の続き（ループで先頭の前に来る音の続き）を重ねる
  for (let i = 0; i < fade; i++) {
    const a = i / fade
    out[i] = raw[i] * a + raw[len + i] * (1 - a)
  }
  return out
}

/** ctx の文脈のノイズのバッファ（初回だけ作る） */
export function getNoiseBuffers(ctx: BaseAudioContext): NoiseBuffers {
  const hit = cache.get(ctx)
  if (hit) return hit
  const sr = ctx.sampleRate
  const rnd = stream(SEED, 'audio/noise')
  const pLen = Math.round(PINK_SECONDS * sr)
  const fade = Math.round(FADE_SECONDS * sr)
  const pink = ctx.createBuffer(2, pLen, sr)
  pink.copyToChannel(pinkChannel(pLen, fade, rnd), 0)
  pink.copyToChannel(pinkChannel(pLen, fade, rnd), 1)
  const wLen = Math.round(WHITE_SECONDS * sr)
  const white = ctx.createBuffer(1, wLen, sr)
  const w = new Float32Array(wLen)
  for (let i = 0; i < wLen; i++) w[i] = rnd() * 2 - 1
  white.copyToChannel(w, 0)
  const bufs = { pink, white }
  cache.set(ctx, bufs)
  return bufs
}
