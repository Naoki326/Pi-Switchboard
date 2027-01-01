import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import type { Mail } from '../src/mail.ts'
import { ownerScope } from '../src/owner-scope.ts'
import { launch } from './fixture.ts'
import { ownerDialog, questions } from './owner-dialog.ts'
import { seedOwner } from './owner-fixture.ts'

test('页面来源、另发分支与成员页的只读定位相互独立', { timeout: 45000 }, async t => {
  const app = await launch()
  t.after(app.close)
  seedOwner(app.dir)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'), { readOnly: true })
  t.after(() => db.close())
  const { page, send } = await ownerDialog(t, app, 7)
  const branch: Mail[] = []
  for (const question of questions) {
    const { letter } = await send(question)
    const scope = ownerScope(db, letter, branch)
    assert.equal(scope.kind, 'selected')
    assert.equal(scope.taskId, 7)
    branch.unshift(letter)
  }
  await page.getByRole('button', { name: '消息操作', exact: true }).last().click()
  await page.getByRole('button', { name: '编辑并另发' }).click()
  await page.getByLabel('编辑原问题').fill('工作 #16 进展如何')
  await page.getByRole('button', { name: '另发给成员1' }).click()
  await page.locator('.mail-answer[data-mail-id="5"]').waitFor()
  const [alternate]: Mail[] = await app.request('/mail')
  assert.equal(alternate.replyTo, branch[1].id)
  const scope = ownerScope(db, alternate, branch.slice(1))
  assert.equal(scope.kind, 'selected')
  assert.equal(scope.taskId, 16)
  await page.goto(`${app.url}/#mail/new/1`)
  const { letter } = await send('这几天你做了什么？')
  assert.equal(letter.replyTo, null)
  assert.equal(letter.context, undefined)
  assert.equal(ownerScope(db, letter, []).kind, 'selected')
})
