/**
 * The OpenCode backend must speak the same turn contract as the agy backend
 * it replaced: streamed text deltas, a terminal `done` per turn, and the
 * OpenCode session id captured from the JSON stream and reused with `-s`
 * on the next turn (Jarvis is one long conversation, not one-shot prompts).
 */
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createOpencodeSession, findOpencodeBinary } from '../bridge/opencode.mjs'

function fakeOpencode(dir) {
  const bin = join(dir, 'fake-opencode')
  const script = `#!/usr/bin/env node
const args = process.argv.slice(2)
const sid = 'ses_fake123'
const text = args.includes('-s') ? 'Bien reçu, deuxième tour.' : 'Bonjour, premier tour.'
console.log(JSON.stringify({ type: 'step_start', sessionID: sid, part: { id: 'p1', type: 'step-start' } }))
console.log(JSON.stringify({ type: 'text', sessionID: sid, part: { id: 'p2', type: 'text', text } }))
console.log(JSON.stringify({ type: 'step_finish', sessionID: sid, part: { id: 'p3', type: 'step-finish', reason: 'stop' } }))
`
  writeFileSync(bin, script)
  chmodSync(bin, 0o755)
  return bin
}

test('findOpencodeBinary honours JARVIS_OPENCODE_BIN', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-oc-'))
  try {
    const bin = fakeOpencode(dir)
    const prev = process.env.JARVIS_OPENCODE_BIN
    process.env.JARVIS_OPENCODE_BIN = bin
    assert.equal(findOpencodeBinary(), bin)
    process.env.JARVIS_OPENCODE_BIN = join(dir, 'does-not-exist')
    assert.equal(findOpencodeBinary(), null)
    if (prev === undefined) delete process.env.JARVIS_OPENCODE_BIN
    else process.env.JARVIS_OPENCODE_BIN = prev
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('opencode session streams text, ends with done, and reuses -s', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-oc-'))
  try {
    const events = []
    const session = createOpencodeSession({
      opencodeBin: fakeOpencode(dir),
      systemPrompt: 'Tu es J.A.R.V.I.S.',
      allowWrites: false,
      workspace: dir,
      sendTurn: (ev) => events.push(ev),
      onTurnEnd: () => {},
    })

    await session.ask('salut Jarvis')
    const firstDone = events.filter((e) => e.type === 'done')
    assert.equal(firstDone.length, 1)
    assert.equal(firstDone[0].text, 'Bonjour, premier tour.')

    await session.ask('encore')
    const dones = events.filter((e) => e.type === 'done')
    assert.equal(dones.length, 2)
    // Only reachable if the second spawn carried `-s ses_fake123`.
    assert.equal(dones[1].text, 'Bien reçu, deuxième tour.')
    assert.equal(events.some((e) => e.type === 'error'), false)
    session.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
