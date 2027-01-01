import assert from 'node:assert/strict'
import { availableParallelism } from 'node:os'
import { test } from 'node:test'
import { WorkSlots } from '../src/work-slots.ts'

function acquire(slots: WorkSlots, id: string, group = 1, signal = new AbortController().signal) {
  return slots.acquire(id, group, signal, () => assert.fail(`unexpected timeout: ${id}`))
}

test('a release immediately refills one slot without waiting for the other runs', async () => {
  const slots = new WorkSlots(2)
  await Promise.all([acquire(slots, 'a'), acquire(slots, 'b')])
  const c = acquire(slots, 'c')
  const d = acquire(slots, 'd')
  assert.equal(slots.inspect('c')?.position, 1)
  assert.equal(slots.inspect('d')?.position, 2)
  slots.release('b')
  slots.release('b')
  assert.equal(slots.inspect('b'), undefined)
  assert.equal(slots.inspect('c')?.queued, false)
  assert.equal(slots.inspect('a')?.busy, 2)
  assert.equal(slots.inspect('d')?.position, 1)
  await c
  slots.release('c')
  await d
  assert.equal(slots.inspect('a')?.busy, 2)
  slots.release('a')
  assert.equal(slots.inspect('d')?.busy, 1)
  slots.release('d')
})

test('an exclusive edit retains its device; a waiting unblock cannot block an idle device or preempt it', async () => {
  const slots = new WorkSlots(2)
  const request = (id: string, device: string, urgent = false) => slots.acquire(id, {
    account: 'animation', urgency: urgent ? 'unblock' : 'commitment', exclusive: [device],
  }, new AbortController().signal, () => assert.fail('unexpected timeout'))
  await request('editing', 'studio')
  const waiting = request('repair', 'studio', true)
  assert.equal(slots.inspect('repair')?.queued, true)
  assert.equal(slots.inspect('repair')?.position, undefined)
  const independent = request('record', 'mic')
  assert.equal(slots.inspect('record')?.queued, false)
  slots.release('record')
  assert.equal(slots.inspect('editing')?.queued, false)
  assert.equal(slots.inspect('repair')?.queued, true)
  slots.release('editing')
  await Promise.all([independent, waiting])
  slots.release('repair')
})

test('borrowing another device does not reset whose turn it is on the busy one', async () => {
  const slots = new WorkSlots(2)
  const use = (id: string, account: string, device: string) => slots.acquire(id,
    { account, urgency: 'commitment', exclusive: [device] }, new AbortController().signal, () => assert.fail())
  await use('a1', 'animation', 'renderer')
  const a2 = use('a2', 'animation', 'renderer')
  const research = use('b1', 'research', 'renderer')
  await use('other', 'studio', 'mic')
  slots.release('other')
  slots.release('a1')
  assert.equal(slots.inspect('b1')?.queued, false)
  assert.equal(slots.inspect('a2')?.queued, true)
  slots.release('b1')
  await Promise.all([a2, research])
  slots.release('a2')
})

test('investments take turns, including the last admitted account, with FIFO within each account', async () => {
  const slots = new WorkSlots(1)
  await acquire(slots, 'a1', 1)
  const a2 = acquire(slots, 'a2', 1)
  const a3 = acquire(slots, 'a3', 1)
  const b1 = acquire(slots, 'b1', 2)
  const b2 = acquire(slots, 'b2', 2)
  const c1 = acquire(slots, 'c1', 3)
  const order = ['b1', 'c1', 'a2', 'b2', 'a3']
  assert.deepEqual(order.map(id => slots.inspect(id)?.position), [1, 2, 3, 4, 5])
  slots.release('a1')
  for (const id of order) {
    assert.equal(slots.inspect(id)?.queued, false, id)
    slots.release(id)
  }
  await Promise.all([a2, a3, b1, b2, c1])
})

test('a newly ready investment follows the current editor, even with a backlog of edits', async () => {
  const slots = new WorkSlots(1)
  await acquire(slots, 'held', 9)
  const first = acquire(slots, 'a1', 1)
  const next = acquire(slots, 'a2', 1)
  slots.release('held')
  await first
  const research = acquire(slots, 'b1', 2)
  assert.equal(slots.inspect('b1')?.position, 1)
  slots.release('a1')
  assert.equal(slots.inspect('b1')?.queued, false)
  slots.release('b1')
  await Promise.all([research, next])
  slots.release('a2')
})

test('abort rejects before admission, removes queued runs immediately and preserves other accounts', async () => {
  const slots = new WorkSlots(1)
  const cancel = new AbortController()
  const reason = Error('stopped')
  await acquire(slots, 'running')
  const cancelled = acquire(slots, 'queued', 2, cancel.signal)
  const next = acquire(slots, 'next', 3)
  cancel.abort(reason)
  assert.equal(slots.inspect('queued'), undefined)
  assert.equal(slots.inspect('next')?.position, 1)
  await assert.rejects(cancelled, error => error === reason)
  await assert.rejects(acquire(slots, 'early', 4, cancel.signal), error => error === reason)
  assert.equal(slots.inspect('early'), undefined)
  slots.release('running')
  await next
  slots.release('next')
})

test('an abort listener releasing capacity cannot admit a run being cancelled', async () => {
  const slots = new WorkSlots(1)
  await acquire(slots, 'running')
  const cancel = new AbortController()
  cancel.signal.addEventListener('abort', () => slots.release('running'))
  const cancelled = acquire(slots, 'queued', 2, cancel.signal)
  const next = acquire(slots, 'next', 2)
  cancel.abort()
  await assert.rejects(cancelled, { name: 'AbortError' })
  assert.equal(slots.inspect('queued'), undefined)
  assert.equal(slots.inspect('next')?.queued, false)
  await next
  slots.release('next')
})

test('idle time starts on admission, touch extends it and timeout never frees a live slot', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 })
  const slots = new WorkSlots(1, 100)
  const control = new AbortController()
  let calls = 0
  await slots.acquire('a', 1, control.signal, () => {
    calls++
    control.abort()
  })
  const b = acquire(slots, 'b', 2)
  t.mock.timers.tick(90)
  slots.touch('a')
  assert.equal(slots.inspect('a')?.lastProgressAt, new Date(90).toISOString())
  t.mock.timers.tick(99)
  assert.equal(calls, 0)
  t.mock.timers.tick(1)
  assert.equal(calls, 1)
  slots.touch('a')
  t.mock.timers.tick(300)
  assert.equal(calls, 1)
  assert.equal(slots.inspect('a')?.busy, 1)
  assert.equal(slots.inspect('b')?.position, 1)
  slots.release('a')
  await b
  assert.deepEqual(slots.inspect('b'), {
    queued: false, lastProgressAt: new Date(490).toISOString(), busy: 1, limit: 1,
  })
  t.mock.timers.tick(99)
  slots.release('b')
  t.mock.timers.tick(100)
})

test('duplicate IDs cannot replace a queued or active run', async () => {
  const slots = new WorkSlots(1)
  await acquire(slots, 'a')
  const b = acquire(slots, 'b')
  await assert.rejects(acquire(slots, 'a', 2))
  await assert.rejects(acquire(slots, 'b', 2))
  slots.release('a')
  await b
  slots.release('b')
})

test('environment defaults, constructor overrides and invalid settings keep a usable limit and timer', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const keys = ['SWITCHBOARD_SLOTS', 'SWITCHBOARD_IDLE_MS']
  for (const key of keys) {
    const original = process.env[key]
    t.after(() => {
      if (original === undefined) delete process.env[key]
      else process.env[key] = original
    })
    delete process.env[key]
  }
  async function check(slots: WorkSlots, limit: number, idleMs: number) {
    let calls = 0
    await slots.acquire('run', 1, new AbortController().signal, () => { calls++ })
    assert.equal(slots.inspect('run')?.limit, limit)
    t.mock.timers.tick(idleMs - 1)
    assert.equal(calls, 0)
    t.mock.timers.tick(1)
    assert.equal(calls, 1)
    slots.release('run')
  }
  const defaultLimit = Math.max(8, availableParallelism())
  await check(new WorkSlots(), defaultLimit, 1_200_000)
  process.env.SWITCHBOARD_SLOTS = '3'
  process.env.SWITCHBOARD_IDLE_MS = '70'
  await check(new WorkSlots(), 3, 70)
  await check(new WorkSlots(2, 45), 2, 45)
  for (const value of ['0', '-1', '2.5', '9ms', 'Infinity', '9007199254740992']) {
    process.env.SWITCHBOARD_SLOTS = process.env.SWITCHBOARD_IDLE_MS = value
    await check(new WorkSlots(), defaultLimit, 1_200_000)
  }
  await check(new WorkSlots(NaN, 2_147_483_648), defaultLimit, 1_200_000)
})
