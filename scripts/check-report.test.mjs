// check-report.mjs の合否の代表例を確かめる。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('./check-report.mjs', import.meta.url))

function run(report, status = '0') {
  const dir = mkdtempSync(join(tmpdir(), 'check-report-'))
  try {
    const file = join(dir, 'report.json')
    writeFileSync(file, typeof report === 'string' ? report : JSON.stringify(report))
    return spawnSync(process.execPath, [script, file, status], { encoding: 'utf8' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const approve = { file: 'a.js', score: 20, verdict: 'APPROVE', violations: { critical: [], warnings: [] } }

test('全件 APPROVE なら合格する', () => {
  const result = run({ results: [approve], hasReject: false, hasReview: false })
  assert.equal(result.status, 0, result.stderr)
})

test('REVIEW だけでも CLI の終了コードが 0 でも失敗する', () => {
  const review = { file: 'b.js', score: 50, verdict: 'REVIEW', violations: { critical: [], warnings: ['w'] } }
  const result = run({ results: [approve, review], hasReject: false, hasReview: true })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /b\.js/)
})

test('CLI の更新通知が JSON の前にあっても全件 APPROVE なら合格する', () => {
  const notice = '\n━━━━━━━━\n  A new version of XRift CLI is available!\n  Current version: 0.26.0\n  Latest version: 0.27.0\n━━━━━━━━\n\n'
  const report = { results: [approve], hasReject: false, hasReview: false }
  const result = run(notice + JSON.stringify(report, null, 2) + '\n')
  assert.equal(result.status, 0, result.stderr)
})

test('JSON の外に更新通知以外の出力（設定の警告など）があれば失敗し、その行を示す', () => {
  const notice = '\n━━━━━━━━\n  A new version of XRift CLI is available!\n━━━━━━━━\n\n'
  const warning = '\n⚠ Permission warnings:\n  - "no-such-rule" は不明なルールです\n\n'
  const report = { results: [approve], hasReject: false, hasReview: false }
  const result = run(notice + warning + JSON.stringify(report, null, 2) + '\n')
  assert.equal(result.status, 1)
  assert.match(result.stderr, /no-such-rule/)
})

test('検査した JS が 0 件なら失敗する', () => {
  const result = run({ results: [], hasReject: false, hasReview: false })
  assert.equal(result.status, 1)
})
