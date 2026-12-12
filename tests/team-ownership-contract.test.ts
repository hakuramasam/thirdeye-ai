import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'

const organization = JSON.parse(readFileSync('team/organization.json', 'utf8')) as {
  units: Array<{ id: string; owns_paths: string[] }>
}

test('every role skill declares exactly its canonical implementation ownership', () => {
  for (const unit of organization.units) {
    const slug = unit.id.replace(/^tdt_/, '')
    const path = `team/agents/${slug}/SKILL.md`
    const skill = readFileSync(path, 'utf8')
    const match = skill.match(/^## Canonical implementation ownership\s*\n([\s\S]*?)(?=\n## |\s*$)/m)

    assert.ok(match, `${unit.id} must distinguish canonical implementation ownership from review/work areas in ${path}`)
    const declared = [...match[1].matchAll(/`([^\`]+)`/g)].map((entry) => entry[1]).sort()
    assert.deepEqual(
      declared,
      [...unit.owns_paths].sort(),
      `${unit.id} skill ownership must exactly match team/organization.json; review paths belong in a separate section`,
    )
  }
})
