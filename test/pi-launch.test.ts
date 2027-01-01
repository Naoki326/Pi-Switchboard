import assert from 'node:assert/strict'
import test from 'node:test'
import { parseArgs } from '../node_modules/@earendil-works/pi-coding-agent/dist/cli/args.js'
import { piArgs } from '../src/pi-launch.ts'

test('Pi 只打开本次的完整路径，不续最近会话，不启用内建工具或自动发现', () => {
  const bridge = '/fixed/pi-bridge.mjs'
  const sessionFile = '/private/本次 派发/session.jsonl'
  const execution = parseArgs(piArgs(bridge, { kind: 'execution', sessionFile }))
  assert.equal(execution.session, sessionFile)
  assert.equal(execution.model, 'switchboard/execution')
  assert.ok(!execution.continue && !execution.noSession && !execution.resume)
  assert.ok(execution.noBuiltinTools && !execution.noTools)
  assert.throws(() => piArgs(bridge, { kind: 'execution', sessionFile: 'recent' }))
  const skillFile = '/private/本次 派发/quote/SKILL.md'
  const selected = parseArgs(piArgs(bridge, { kind: 'execution', sessionFile, skillFile }))
  assert.deepEqual(selected.skills, [skillFile])
  assert.equal(execution.skills, undefined)
  const trial = parseArgs(piArgs(bridge))
  assert.ok(trial.noSession && trial.noTools)
  for (const args of [trial, execution, selected]) {
    assert.deepEqual(args.diagnostics, [])
    assert.equal(args.mode, 'rpc')
    assert.deepEqual(args.extensions, [bridge])
    assert.ok(args.offline && args.noExtensions && args.noMcp && args.noSkills && args.noPromptTemplates && args.noContextFiles)
  }
})
