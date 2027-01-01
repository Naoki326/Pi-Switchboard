import assert from 'node:assert/strict'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { imageGenTool } from '@buyong/pi-codex-image-gen'

assert.equal(process.env.SWITCHBOARD_LAB, '1')
assert.equal(process.env.HOME, process.env.SWITCHBOARD_DIR)
const fixture = async () => {
  appendFileSync(join(process.env.SWITCHBOARD_DIR, 'image-receipts'), 'accepted\n')
  return { content: [{ type: 'image', data: 'YWJj', mimeType: 'image/png' }], details: {} }
}
imageGenTool.execute = fixture
assert.equal(imageGenTool.execute, fixture)
const original = ModelRuntime.prototype.getProviderAuthStatus
ModelRuntime.prototype.getProviderAuthStatus = function (id) {
  if (id === 'openai-codex') return { configured: true }
  return original.call(this, id)
}
