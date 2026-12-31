import assert from 'node:assert/strict'
import test from 'node:test'
import { parseArtifact } from '../src/artifacts/contract.ts'
import { viewHelp } from '../src/artifacts/view-help.ts'
import { parseViewIndex, validateViewPackage, viewReport } from '../src/artifacts/view-package.ts'

const template = JSON.parse(viewHelp().match(/^模板=(.+)$/m)![1])
const read = (name: string) => Buffer.from(template.files['artifact-views/' + name])

test('公开模板通过正式契约，错误版本、缺包、歧义和无效锚点能区分', async () => {
  const [pin] = parseViewIndex(read('index.json'))
  const manifest = read('excerpt/manifest.json'), module = read('excerpt/main.js')
  const view = await validateViewPackage(pin, manifest, module)
  const draft = parseArtifact(JSON.parse(read('excerpt/sample.json').toString()))
  assert.deepEqual(draft, template.draft)
  const [ok] = viewReport([view], draft)
  assert.equal(ok.selected, 'excerpt')
  assert.equal(ok.issue, undefined)
  assert.deepEqual(ok.anchors, [{ sectionId: 'opening', blockId: 'line' }])
  assert.match(viewReport([], draft)[0].issue!, /索引/)
  assert.match(viewReport([{ ...view, apiMajor: 2 }], draft)[0].issue!, /apiMajor/)
  assert.match(viewReport([{ ...view, requiredFeatures: ['missing'] }], draft)[0].issue!, /requiredFeatures/)
  const [projection] = draft.projections!
  projection.schemaVersion = 2
  assert.match(viewReport([view], draft)[0].issue!, /accepts/)
  projection.schemaVersion = 1
  delete projection.preferredView
  assert.match(viewReport([view, { ...view, id: 'other' }], draft)[0].issue!, /preferredView/)
  projection.anchors[0].sectionId = 'deleted'
  assert.throws(() => parseArtifact(draft), /anchors/)
  await assert.rejects(validateViewPackage(pin, manifest, Buffer.concat([module, Buffer.from(' ')])), /digest/)
})
