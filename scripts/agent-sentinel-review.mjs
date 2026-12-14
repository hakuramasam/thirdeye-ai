import { execFileSync } from 'node:child_process'

const base = process.env.BASE_SHA
if (!base || !/^[0-9a-f]{40}$/i.test(base)) throw new Error('Missing or invalid PR base SHA')
execFileSync('git', ['cat-file', '-e', `${base}^{commit}`], { stdio: 'ignore' })
const diff = execFileSync('git', ['diff', '--no-ext-diff', '--unified=0', `${base}...HEAD`], { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 })
const changed = execFileSync('git', ['diff', '--name-only', `${base}...HEAD`], { encoding: 'utf8' }).trim().split('\n').filter(Boolean)
const findings = []
const added = diff.split('\n').filter((line) => line.startsWith('+') && !line.startsWith('+++')).join('\n')

const secretPatterns = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bsk-(?:proj|ant)-[A-Za-z0-9_-]{20,}\b/,
]
for (const pattern of secretPatterns) if (pattern.test(added)) findings.push(`Potential credential pattern detected: ${pattern}`)

for (const file of changed.filter((x) => x.startsWith('.github/workflows/') && /\.(yml|yaml)$/.test(x))) {
  const content = execFileSync('git', ['show', `HEAD:${file}`], { encoding: 'utf8' })
  if (/^\s*permissions:\s*write-all\s*$/m.test(content)) findings.push(`${file}: permissions: write-all is prohibited`)
  if (/^\s*pull_request_target\s*:/m.test(content)) findings.push(`${file}: pull_request_target requires a separately approved threat model`)
}
try {
  execFileSync('git', ['diff', '--check', `${base}...HEAD`], { stdio: 'pipe' })
} catch {
  findings.push('git diff --check found whitespace errors or conflict markers')
}

if (findings.length) {
  console.error('SENTINEL deterministic security review: FAIL')
  for (const finding of findings) console.error(`- ${finding}`)
  process.exit(1)
}
console.log(`SENTINEL deterministic security review: PASS (${changed.length} changed paths checked)`)
console.log('Scope: credential-pattern scan, workflow permission hazards, pull_request_target usage and git diff whitespace validation.')
console.log('This automated result is not a complete security audit or human SENTINEL sign-off.')
