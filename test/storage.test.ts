import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { day } from '../src/storage-inventory.ts'
import { storageService } from '../src/storage.ts'
import { McpClient } from '@earendil-works/pi-mcp'
import { controlTransport } from '../src/control-mcp.ts'
import { controlHost } from '../src/control-host.ts'
import { taskTeam } from '../src/team.ts'
import { serve } from './fixture.ts'

async function fixture(t: TestContext) {
  const project = realpathSync.native(await mkdtemp(join(tmpdir(),'storage-')))
  const dir = join(project,'.switchboard')
  const scratch = join(project,'.scratch')
  const db = new DatabaseSync(':memory:')
  t.after(async () => { db.close(); await rm(project,{ recursive:true,force:true }) })
  db.exec(`CREATE TABLE releases(id,status,revision,updatedAt,message);
    CREATE TABLE revisions(data); CREATE TABLE project_resources(path,removed DEFAULT 0);`)
  let time = Date.parse('2026-01-01T00:00:00Z')
  const start = () => storageService(db,project,() => '周序',() => time)
  async function add(status = 'succeeded', message = '') {
    const id = crypto.randomUUID()
    db.prepare('INSERT INTO releases VALUES(?,?,?,?,?)').run(id,status,'rev',new Date(time).toISOString(),message)
    const folder = join(scratch,'releases',id), source = join(folder,'source'), log = join(folder,'release.log')
    const backup = join(scratch,'backups','release-' + id)
    await mkdir(source,{recursive:true}); await writeFile(join(source,'test'),'abc'); await writeFile(log,'log')
    if (status === 'succeeded') {
      await mkdir(join(backup,'.switchboard'),{ recursive:true }); await mkdir(join(backup,'dist'))
      for (const file of ['index.html','app.js','app.css']) await writeFile(join(backup,'dist',file),'asset')
      await writeFile(join(backup,'files.json'),'[]')
      const before = new DatabaseSync(join(backup,'.switchboard','board.sqlite'))
      before.exec('CREATE TABLE releases(id,status,revision)')
      before.prepare("INSERT INTO releases VALUES(?,'switching','rev')").run(id); before.close()
    }
    return { id,folder,source,log,backup }
  }
  return { project,db,dir,scratch,start,add,advance: (days: number) => { time += days*day } }
}

test('巡检仅回收启用后的成功验证副本，保留旧副本、日志、备份和未登记内容；预览后可手动清理', async t => {
  const f = await fixture(t)
  const legacy = await f.add(), service = f.start(), current = await f.add(), failed = await f.add('failed')
  const other = join(f.scratch,'releases',crypto.randomUUID(),'source')
  await mkdir(other,{recursive:true}); await writeFile(join(current.folder,'unmanaged'),'keep')
  assert.equal(service.due(),false); f.advance(1); assert.ok(service.due())
  const result = await service.run('daily')
  assert.equal(result.report?.removed,3); assert.equal(result.report?.reclaimable,3)
  assert.equal(existsSync(current.source),false); assert.ok(existsSync(legacy.source))
  assert.equal(f.start().due(),false)
  const cleaned = await f.start().run('clean',result.report?.at)
  assert.equal(cleaned.report?.items,0); assert.equal(existsSync(legacy.source),false)
  for (const path of [legacy.log,current.log,other,failed.source,current.backup,legacy.backup,join(current.folder,'unmanaged')]) assert.ok(existsSync(path))
})

test('天数策略只回收过期副本及可核对的旧备份，损坏的新备份不能代替最后有效备份', async t => {
  const f = await fixture(t), service = f.start()
  const first = await f.add(), conflict = await f.add('conflict'), rollback = await f.add('rolled_back')
  const interrupted = await f.add('failed','发布进程中断，实际上线状态待核对，未自动重试。')
  const manual = join(f.scratch,'backups','before-test'); await mkdir(manual)
  await writeFile(join(rollback.folder,'failed-board.sqlite'),'keep')
  f.advance(5); const second = await f.add(), broken = await f.add()
  await writeFile(join(broken.backup,'.switchboard','board.sqlite'),'broken')
  const recent = await f.add('failed')
  for (const invalid of [null,{}, {backupDays:0,failedDays:-1}, {backupDays:1.2,failedDays:1}, {backupDays:1,failedDays:2,path:'/' }]) {
    await assert.rejects(service.run('policy',invalid),/天数/)
  }
  const policy = {backupDays:5,failedDays:3}
  const result = await service.run('policy',policy)
  assert.deepEqual(f.start().status().policy,policy); assert.equal(result.report!.protectedBackups,3); assert.equal(result.report!.backupItems,1)
  assert.ok(existsSync(first.backup)); await service.run('daily')
  for (const path of [conflict.source,rollback.source,first.backup]) assert.ok(!existsSync(path))
  for (const path of [second.backup,broken.backup,manual,recent.source,interrupted.source,join(rollback.folder,'failed-board.sqlite')]) assert.ok(existsSync(path))
  await service.run('policy',{backupDays:null,failedDays:null}); f.advance(30); await service.run('daily')
  assert.ok(existsSync(recent.source))
})

test('过期预览、扫描后文件变化、并发清理及发布交接均不越界；保护链接和已登记的项目', async t => {
  const f = await fixture(t), service = f.start()
  const current = await f.add(), linked = await f.add(), registered = await f.add()
  const foreign = join(f.project,'secret'); await mkdir(foreign); await writeFile(join(foreign,'data'),'secret')
  await symlink(foreign,join(linked.source,'redirect'),'junction')
  f.db.prepare('INSERT INTO project_resources(path) VALUES(?)').run(registered.source)
  const scanning = service.run('scan'); await assert.rejects(service.run('scan'),/巡检/)
  const preview = (await scanning).report!
  assert.equal(preview.items,1)
  await assert.rejects(service.run('clean','old'),/预览/)
  await writeFile(join(current.source,'changed'),'keep')
  await assert.rejects(service.run('clean',preview.at),/范围/); assert.ok(existsSync(current.source))
  const publishing = await f.add('checking'); await assert.rejects(service.run('daily'),/发布/)
  f.db.prepare("UPDATE releases SET status='queued' WHERE id=?").run(publishing.id)
  await service.run('daily')
  assert.equal(await readFile(join(foreign,'data'),'utf8'),'secret')
  for (const item of [publishing,linked,registered]) assert.ok(existsSync(item.source))
})

test('私有库压缩保留快照和交付引用，开发目录永远不列入回收范围', async t => {
  const f = await fixture(t), service = f.start()
  const root = crypto.randomUUID(), store = join(f.dir,'development',root)
  await mkdir(store,{recursive:true})
  const git = (...args:string[]) => execFileSync('git',['--git-dir=.',...args],{cwd:store,input:'private',encoding:'utf8'}).trim()
  git('init','--bare','-q'); const blob = git('hash-object','-w','--stdin')
  git('update-ref','refs/snapshots/base',blob)
  f.db.prepare('INSERT INTO revisions VALUES(?)').run(JSON.stringify({root}))
  const result = await service.run('daily')
  assert.equal(result.report?.items,0); assert.ok(result.report!.development > 0)
  assert.equal(git('cat-file','-p','refs/snapshots/base'),'private')
  assert.match(git('count-objects','-v'),/in-pack: 1/)
})

test('周序私聊经 MCP 按已保存范围维护，不接受路径；其他成员只读，工作不能调用清理', async t => {
  const f = await fixture(t), service = f.start(), entry = await f.add()
  const {db} = f
  db.exec(`CREATE TABLE tasks(id INTEGER PRIMARY KEY); CREATE TABLE agents(id INTEGER PRIMARY KEY,name,role,provider,model); INSERT INTO agents(id) VALUES(1),(5);`)
  const unused = () => assert.fail('不应操作工作')
  const host = controlHost(db,f.dir,taskTeam(db),write => write(),{create:unused,repair:unused,
    workInfo:{read:unused,brief:unused,search:unused,detail:unused}},()=>0)
  host.storage = { ...service, steward: () => ({stewardId:5,steward:'周序',repo:'repo',branch:'master'}) }
  async function open(actor:number, work = false) {
    const client = new McpClient({name:'test',version:'1'})
    const session = { ...host, actor,signal:new AbortController().signal,taskIds:new Set<number>() }
    await client.connect(await controlTransport(work ? {...session,kind:'work',taskId:1} : {...session,kind:'chat'},async()=>{}))
    t.after(() => client.close()); return client
  }
  const user = await open(1), maintainer = await open(5), task = await open(5,true)
  assert.ok(!(await user.callTool('storage_status',{})).isError)
  assert.ok((await user.callTool('storage_policy',{backupDays:0})).isError)
  assert.ok(!(await task.listTools()).some(tool => tool.name === 'storage_clean'))
  await assert.rejects(maintainer.callTool('storage_clean',{at:'now',path:'..'}))
  assert.ok(!(await maintainer.callTool('storage_policy',{failedDays:5})).isError)
  assert.deepEqual(service.status().policy,{backupDays:null,failedDays:5})
  const at = service.status().report!.at
  assert.ok((await user.callTool('storage_clean',{at})).isError); assert.ok(existsSync(entry.source))
  assert.ok(!(await maintainer.callTool('storage_clean',{at})).isError); assert.ok(!existsSync(entry.source))
})

test('合成实例的存储接口预览、持久化、拒绝陈旧操作，演练不接入', async t => {
  const f = await fixture(t)
  const launch = (lab = false) => serve(f.dir, join(f.dir,'pi'), lab, false, undefined, undefined, f.project)
  const app = await launch()
  const policy = { backupDays:null, failedDays:0 }
  try {
    assert.equal((await app.request('/storage')).report,null)
    const {report} = await app.request('/storage/scan',{})
    assert.equal(report.items,0)
    await app.request('/storage/policy',policy)
    await assert.rejects(app.request('/storage/clean',{at:report.at}),/预览/)
    const result = await app.request('/storage/clean',{at:(await app.request('/storage')).report.at})
    assert.equal(result.report.removed,0)
  } finally { await app.close() }
  const again = await launch()
  try { assert.deepEqual((await again.request('/storage')).policy,policy) } finally { await again.close() }
  const lab = await launch(true)
  try { assert.equal((await fetch(lab.url+'/api/storage')).status,404) } finally { await lab.close() }
})
