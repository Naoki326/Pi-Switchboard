import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { McpClient } from '@earendil-works/pi-mcp'
import { businessTransport } from '../src/business-mcp.ts'
import { piTools } from '../src/pi-tools.ts'
import { submissionTool } from '../src/submission-tool.ts'
import { workReader, type WorkContext } from '../src/run-context.ts'

test('MCP discovers and records a submission only in the run bound by the host', async t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('CREATE TABLE artifact_drafts(runId TEXT, attempt TEXT)')
  const work: WorkContext = { brief: '核验交回版本', materials: '原始输入已固定', requirements: '', team: '',
    handovers: '', priorRequest: '', board: () => [] }
  const controller = new AbortController()
  const operations = piTools([workReader(db, 'bound', work, []), submissionTool(db, 'bound', work, async () => 'selected-tree')])
  const { transport } = await businessTransport(operations, controller.signal)
  const client = new McpClient({ name: 'observer', version: '1' })
  await client.connect(transport)
  t.after(() => client.close())
  const tools = await client.listTools()
  assert.deepEqual(tools.map(tool => tool.name), ['read_board', 'submit_delivery'])
  assert.deepEqual(tools[1].inputSchema.required, ['report', 'evidence'])
  assert.ok(tools[1].outputSchema)
  assert.deepEqual((await client.callTool('read_board', { section: 'work' })).content,
    [{ type: 'text', text: '核验交回版本\n原始输入已固定' }])
  assert.equal((await client.callTool('submit_delivery', { report: '试作' })).isError, true)
  const submission = () => work.submission
  assert.equal(submission(), undefined)
  const receipt = await client.callTool('submit_delivery', { report: '试作', evidence: '对照原始输入' })
  assert.deepEqual(receipt.structuredContent, { state: 'recorded' })
  assert.equal(submission()?.tree, 'selected-tree')
  assert.match(receipt.content[0].type === 'text' ? receipt.content[0].text : '', /结束时核对原件/)
  await assert.rejects(client.callTool('post_board', { text: '没有此工具' }))
})
