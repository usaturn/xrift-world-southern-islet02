/**
 * 段階的な生成の実行キュー（Spec §4.2・§4.6）。Worker は使わない（xrift check の禁止事項）。
 *
 * - 生成は Generator で書き、区切りのよい所で `yield` する。キューは壁時計で 8 ms ずつ進め、
 *   次の区切りを MessageChannel（無ければ setTimeout(0)）で予約する。フレームとは独立に進み、XR 中も止まらない。
 * - debugHooks.fastJobs のとき 1 回 50 ms（SwiftShader では 1 フレームに 1〜3 s かかり、フレームに縛ると数分になるため）。
 * - 先に入れた生成から順に進める（FIFO）。生成の中の例外は console.error に出し、その Promise を reject する。
 */
import { debugHooks } from './debug'

interface Job {
  label: string
  gen: Generator<void, void, void>
  resolve: () => void
  reject: (e: unknown) => void
}

const queue: Job[] = []

export const jobs: { readonly pending: number } = {
  get pending() {
    return queue.length
  },
}

let scheduled = false
let channel: MessageChannel | null = null

function schedule(): void {
  if (scheduled) return
  scheduled = true
  if (typeof MessageChannel !== 'undefined') {
    if (!channel) {
      channel = new MessageChannel()
      channel.port1.onmessage = run
    }
    channel.port2.postMessage(null)
  } else {
    setTimeout(run, 0)
  }
}

function run(): void {
  scheduled = false
  const budget = debugHooks.fastJobs ? 50 : 8
  const start = performance.now()
  while (queue.length > 0 && performance.now() - start < budget) {
    const job = queue[0]
    let done = false
    try {
      done = job.gen.next().done === true
    } catch (error) {
      queue.shift()
      console.error(`[jobs] '${job.label}' failed`, error)
      job.reject(error)
      continue
    }
    if (done) {
      queue.shift()
      job.resolve()
    }
  }
  if (queue.length > 0) schedule()
}

/** 生成をキューに入れる。yield ごとに区切って進め、終わったら resolve する */
export function enqueue(label: string, gen: Generator<void, void, void>): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    queue.push({ label, gen, resolve, reject })
    schedule()
  })
}
