import assert from 'node:assert/strict'
import test from 'node:test'
import { launch } from './fixture.ts'
import type { VersionRef } from '../src/artifacts/versions.ts'

const path = ({ artifactId, versionId }: VersionRef) => `/artifacts/${artifactId}/versions/${versionId}`

test('不建工作即可保存同名文稿，按作品和版本一起读，列表不带正文', { timeout: 20000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const save = (text: string) => app.request('/artifacts', { requestId: crypto.randomUUID(), title: '报价报告', text })
  const a = await save('甲 621 元\r\n')
  const b = await save('乙 591 元')
  assert.notEqual(a.artifactId, b.artifactId)
  assert.notEqual(a.versionId, b.versionId)
  const versions = await app.request('/artifacts')
  assert.equal(versions.length, 2)
  assert.doesNotMatch(JSON.stringify(versions), /621 元|591 元|manifest|draft/)
  assert.equal(a.author, '我')
  assert.equal(a.taskId, null)
  assert.equal((await app.request(path(a))).draft.sections[0].blocks[0].text, '甲 621 元\r\n')
  assert.equal((await app.request(path(b))).draft.sections[0].blocks[0].text, '乙 591 元')
  await assert.rejects(app.request(path({ ...a, versionId: b.versionId })), /版本/)
  assert.deepEqual(await app.request('/tasks'), [])
})

test('并行候选都从指定原版派生，重启和重投不增版，同号异文拒绝', { timeout: 20000 }, async t => {
  const app = await launch()
  const title = '报价报告'
  const project = await app.request('/projects', { path: app.project })
  const initial = { requestId: 'start', title, text: '甲', projectId: project.id }
  const first = await app.request('/artifacts', initial)
  const parent = { artifactId: first.artifactId, versionId: first.versionId }
  const save = { requestId: 'a', title, text: '乙', parent }
  const [a, b, retry] = await Promise.all([save, { ...save, requestId: 'b', text: '丙' }, save]
    .map(input => app.request('/artifacts', input))).finally(app.close)
  const again = await launch(app.dir)
  t.after(again.close)
  assert.deepEqual(a, retry)
  assert.deepEqual(await again.request('/artifacts', save), a)
  assert.deepEqual(await again.request('/artifacts', initial), first)
  await assert.rejects(again.request('/artifacts', { ...save, text: '丁' }), /请求编号/)
  await assert.rejects(again.request('/artifacts', { ...save, requestId: 'x', parent: { versionId: a.versionId } }), /版本/)
  await assert.rejects(again.request('/artifacts', { ...save, requestId: 'x', projectId: null }), /项目/)
  assert.equal((await again.request('/artifacts')).length, 3)
  for (const v of [a, b]) {
    assert.equal(v.parentVersionId, first.versionId)
    assert.equal(v.artifactId, first.artifactId)
    assert.equal(v.projectId, project.id)
  }
  assert.notEqual(a.versionId, b.versionId)
  for (const [i, v] of [first, a, b].entries()) {
    assert.equal((await again.request(path(v))).draft.sections[0].blocks[0].text, ['甲', '乙', '丙'][i])
  }
  assert.deepEqual(await again.request('/tasks'), [])
})
