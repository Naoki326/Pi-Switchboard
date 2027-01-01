import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Server } from 'node:http'
import { join } from 'node:path'
import { mock } from 'node:test'

assert.equal(process.env.SWITCHBOARD_LAB, '1')
const file = join(process.env.SWITCHBOARD_DIR, 'clock.txt')
mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-01-01T01:53:46.177Z') })
const emit = Server.prototype.emit
Server.prototype.emit = function (event, ...args) {
  if (event === 'request') mock.timers.setTime(Date.parse(readFileSync(file, 'utf8')))
  return emit.call(this, event, ...args)
}
