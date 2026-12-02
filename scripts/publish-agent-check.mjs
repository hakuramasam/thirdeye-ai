import { readFileSync } from 'node:fs'

const required = ['GITHUB_TOKEN', 'GITHUB_REPOSITORY', 'GITHUB_SHA', 'GITHUB_EVENT_PATH', 'CHECK_NAME', 'CHECK_CONCLUSION']
for (const key of required) {
  if (!process.env[key]) throw new Error(`Missing required environment variable: ${key}`)
}

const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'))
if (event.action && !['opened', 'synchronize', 'reopened', 'ready_for_review'].includes(event.action)) {
  throw new Error(`Unsupported pull request action: ${event.action}`)
}
const pr = event.pull_request
if (!pr || !pr.head?.sha || !pr.base?.repo?.full_name) {
  throw new Error('This publisher only accepts pull_request events')
}
if (pr.head.sha !== process.env.GITHUB_SHA) {
  throw new Error('Event head SHA does not match the requested check SHA')
}
if (pr.base.repo.full_name.toLowerCase() !== process.env.GITHUB_REPOSITORY.toLowerCase()) {
  throw new Error('Pull request base repository does not match workflow repository')
}
if (!/^[0-9a-f]{40}$/i.test(process.env.GITHUB_SHA)) throw new Error('Invalid full commit SHA')
if (!['success', 'failure'].includes(process.env.CHECK_CONCLUSION)) throw new Error('Invalid check conclusion')

const [owner, repo] = process.env.GITHUB_REPOSITORY.split('/')
if (!owner || !repo) throw new Error('Invalid repository name')
const token = process.env.GITHUB_TOKEN
if (!token) throw new Error('Dedicated GitHub App token is missing; refusing shared-token fallback')
const headers = {
  authorization: `Bearer ${token}`,
  accept: 'application/vnd.github+json',
  'x-github-api-version': '2022-11-28',
  'content-type': 'application/json',
}
const api = `https://api.github.com/repos/${owner}/${repo}`
const current = await fetch(`${api}/pulls/${pr.number}`, { headers })
if (!current.ok) throw new Error(`Cannot verify current PR head: HTTP ${current.status}`)
const currentPr = await current.json()
if (currentPr.head?.sha !== process.env.GITHUB_SHA) {
  throw new Error('PR head moved during review; stale evidence will not be published')
}
const response = await fetch(`${api}/check-runs`, {
  method: 'POST',
  headers,
  body: JSON.stringify({
    name: process.env.CHECK_NAME,
    head_sha: process.env.GITHUB_SHA,
    status: 'completed',
    conclusion: process.env.CHECK_CONCLUSION,
    details_url: `https://github.com/${owner}/${repo}/actions/runs/${process.env.GITHUB_RUN_ID ?? ''}`,
    external_id: `${process.env.CHECK_NAME}:${process.env.GITHUB_SHA}:${process.env.GITHUB_RUN_ID ?? 'manual'}`,
    output: {
      title: process.env.CHECK_TITLE ?? process.env.CHECK_NAME,
      summary: process.env.CHECK_SUMMARY ?? 'See workflow logs for evidence.',
    },
  }),
})
if (!response.ok) throw new Error(`GitHub rejected check publication: HTTP ${response.status} ${await response.text()}`)
const result = await response.json()
console.log(`Published ${result.name} for ${result.head_sha} as check run ${result.id}`)
