import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { discoverA2aClient, Role, TaskState, type A2aSendResult } from '../src/a2a-client.ts'

function task(result: A2aSendResult) {
  assert.equal(result.kind, 'task')
  return result.task
}

test('A2A 1.0 JSON-RPC interoperates over HTTP with the official Python server', { timeout: 15_000 }, async t => {
  process.env.SWITCHBOARD_LAB = '1'
  const child = spawn(process.env.A2A_INTEROP_PYTHON ?? 'python', [
    '-I', '-X', 'utf8', fileURLToPath(new URL('./a2a-peer.py', import.meta.url)),
  ], { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } })
  const exited = once(child, 'exit')
  t.after(async () => { child.stdin.end(); await exited })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', text => { stderr += text })
  const lines = createInterface({ input: child.stdout })
  const [origin] = await Promise.race([
    once(lines, 'line', { signal: t.signal }),
    exited.then(([code]) => { throw Error(`Python A2A peer exited ${code}: ${stderr}`) }),
  ]) as [string]
  const binding = { endpoint: origin + '/rpc', tenant: 'interop' }
  const first = await discoverA2aClient(binding, t.signal)
  assert.equal(first.card.name, 'Independent Python peer')
  assert.equal(first.protocolVersion, '1.0')
  const input = (messageId: string, text: string) => ({
    messageId, parts: [{ content: { $case: 'text' as const, value: text } }],
  })

  const direct = await first.send(input('host-direct', 'reply'), t.signal)
  assert.equal(direct.kind, 'message')
  assert.equal(direct.message.role, Role.ROLE_AGENT)
  assert.equal(direct.message.taskId, '')
  assert.deepEqual(direct.message.parts.map(part => part.content), [
    { $case: 'text', value: 'reply to host-direct' }, { $case: 'data', value: null },
  ])
  const reply = await first.send({ ...input('host-followup', 'reply'), contextId: direct.message.contextId }, t.signal)
  assert.equal(reply.kind, 'message')
  assert.equal(reply.message.contextId, direct.message.contextId)

  const start = task(await first.send(input('host-artifact', 'produce artifact'), t.signal))
  assert.equal(start.status.state, TaskState.TASK_STATE_WORKING)
  const reconnected = await discoverA2aClient(binding, t.signal)
  const pending = await reconnected.getTask(start.id, t.signal)
  assert.equal(pending.contextId, start.contextId)
  assert.equal(pending.status.state, TaskState.TASK_STATE_WORKING)
  await reconnected.send(input('host-release', 'release'), t.signal)
  let completed = await reconnected.getTask(start.id, t.signal)
  while (completed.status.state === TaskState.TASK_STATE_WORKING) {
    await delay(20, undefined, { signal: t.signal })
    completed = await reconnected.getTask(start.id, t.signal)
  }
  assert.equal(completed.status.state, TaskState.TASK_STATE_COMPLETED)
  assert.deepEqual(completed.status.message?.parts[0].content, { $case: 'text', value: 'worker finished' })
  assert.equal(completed.artifacts.length, 1)
  const [artifact] = completed.artifacts
  assert.equal(artifact.artifactId, 'fixture-report')
  assert.equal(artifact.parts[2].filename, 'sample.bin')
  assert.deepEqual(artifact.parts.map(part => part.content), [
    { $case: 'text', value: 'verified report' },
    { $case: 'data', value: { input: 'host-artifact', verified: true } },
    { $case: 'raw', value: Buffer.from([0, 128, 255]) },
    { $case: 'url', value: origin + '/never-fetch' },
    { $case: 'data', value: null },
  ])
  await assert.rejects(reconnected.cancelTask(start.id, t.signal), { name: 'TaskNotCancelableError' })
  assert.equal((await reconnected.getTask(start.id, t.signal)).status.state, TaskState.TASK_STATE_COMPLETED)

  const active = task(await reconnected.send(input('host-cancel', 'cancel me'), t.signal))
  const stopped = await reconnected.cancelTask(active.id, t.signal)
  assert.equal(stopped.id, active.id)
  assert.equal(stopped.status.state, TaskState.TASK_STATE_CANCELED)
  assert.equal((await reconnected.getTask(active.id, t.signal)).status.state, TaskState.TASK_STATE_CANCELED)
})
