// xrift check --json の結果を読み、全件 APPROVE のときだけ 0 で終わる。
// CLI 0.26.0 は REVIEW（警告）だけなら終了コード 0 を返すので、終了コードだけでは判定しない。
// 使い方: node scripts/check-report.mjs <report.json> <xrift check の終了コード>
import { readFileSync } from 'node:fs'

const [reportPath, statusText] = process.argv.slice(2)
const problems = []

if (statusText !== '0') {
  problems.push(`xrift check exited with status ${statusText}`)
}

// 新しい版があると CLI は更新通知を標準出力へ出す（0.26.0 の version-check.js。━ の行で囲んだブロック）。
// その通知だけを取り除く。設定の警告（Permission warnings）など JSON の外のほかの出力は捨てずに失敗にする。
const UPDATE_NOTICE = 'A new version of XRift CLI is available!'
const RULE_LINE = /^━+$/

function withoutUpdateNotice(text) {
  const lines = text.split('\n')
  const kept = []
  for (let i = 0; i < lines.length; i++) {
    if (RULE_LINE.test(lines[i].trim())) {
      const end = lines.findIndex((line, j) => j > i && RULE_LINE.test(line.trim()))
      if (end !== -1 && lines.slice(i + 1, end).some((line) => line.trim() === UPDATE_NOTICE)) {
        i = end
        continue
      }
    }
    kept.push(lines[i])
  }
  return kept.join('\n')
}

// JSON として読めないときに、JSON の外の行（警告など）を示す。
function outsideJson(text) {
  const lines = text.split('\n')
  const start = lines.findIndex((line) => line.trimStart().startsWith('{'))
  const end = lines.findLastIndex((line) => line.trimEnd().endsWith('}'))
  const outside = start === -1 || end < start ? lines : [...lines.slice(0, start), ...lines.slice(end + 1)]
  return outside.filter((line) => line.trim() !== '')
}

let report
try {
  const text = withoutUpdateNotice(readFileSync(reportPath, 'utf8'))
  try {
    report = JSON.parse(text)
  } catch (error) {
    problems.push(`cannot read the check report: ${error.message}`)
    for (const line of outsideJson(text)) problems.push(`  unexpected output: ${line}`)
  }
} catch (error) {
  problems.push(`cannot read the check report: ${error.message}`)
}

if (report !== undefined) {
  if (report === null || typeof report !== 'object' || Array.isArray(report)) {
    problems.push('the check report is not a JSON object')
  } else {
    if ('error' in report) {
      problems.push(`xrift check reported an error: ${report.error}`)
    }
    if (!Array.isArray(report.results) || report.results.length === 0) {
      problems.push('the check report has no checked files')
    } else {
      for (const result of report.results) {
        if (result?.verdict !== 'APPROVE') {
          problems.push(`${result?.file}: ${result?.verdict}`)
          const violations = [...(result?.violations?.critical ?? []), ...(result?.violations?.warnings ?? [])]
          for (const violation of violations) {
            problems.push(`  ${JSON.stringify(violation)}`)
          }
        }
      }
    }
    if (report.hasReject !== false) problems.push('hasReject is not false')
    if (report.hasReview !== false) problems.push('hasReview is not false')
  }
}

if (problems.length > 0) {
  for (const problem of problems) console.error(problem)
  console.error('xrift check failed')
  process.exit(1)
}
console.log(`xrift check: all ${report.results.length} files APPROVE`)
