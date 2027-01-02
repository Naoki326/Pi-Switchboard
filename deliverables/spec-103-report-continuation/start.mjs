import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
const commit = '5c8930396415c0651fa256f395667cfe49615d33'
const checkout = resolve(process.argv[2] || '/private/tmp/sb103-continue.eBlaYv/w120')
assert.equal(process.versions.node.split('.')[0],'26')
const temp = mkdtempSync('/private/tmp/report-120-')
const root = join(temp,'app'), board = join(temp,'board'), config = join(board,'pi-config')
mkdirSync(root); mkdirSync(config,{recursive:true})
Object.assign(process.env,{TMPDIR:temp,HOME:temp})
const archive = execFileSync('git',['-C',checkout,'archive',commit,'package.json','src','web','test/*.ts','docs/evidence/artifact-reader/AR-18/reopen-b7.csv'],{maxBuffer:64000000})
execFileSync('tar',['-xf','-','-C',root],{input:archive})
symlinkSync(join(checkout,'node_modules'),join(root,'node_modules'),'dir')
execFileSync('npm',['run','build'],{cwd:root,stdio:'inherit'})
writeFileSync(join(config,'models.json'),JSON.stringify({providers:{offline:{api:'openai-completions',baseUrl:'http://127.0.0.1:1/v1',apiKey:'offline',models:[{id:'offline'}]}}}))
const {serve} = await import(pathToFileURL(join(root,'test/fixture.ts')))
const expires = Date.now()+24*60*1000
const app = await serve(board,config,false,false,undefined,undefined,root)
const timer = setInterval(async()=>{
  if(Date.now()<expires) return
  clearInterval(timer); await app.close(); console.log('Closed',new Date())
},1000)
try {
  const agent = await app.request('/agents',{name:'北辰',role:'报表 · 离线收件',provider:'offline',model:'offline'})
  const text = readFileSync(join(root,'docs/evidence/artifact-reader/AR-18/reopen-b7.csv'),'utf8')
  const {artifactId,versionId} = await app.request('/artifacts',{title:'B7',text,requestId:'b7'})
  const path = `/artifacts/${artifactId}/versions/${versionId}/report`
  const selected = await app.request(path,{rule:'slowest'})
  const {reference,bytes} = await app.request(path+'/pin',{revision:selected.revision,row:'621'})
  assert.ok(bytes>0); assert.equal(reference.excerpt,'621 · 224.69999998807907')
  const mail = await app.request('/mail',{requestId:'handoff',agentId:agent.id,question:'请从这份「最慢两条」的副本加一行。新增行号填 new，恢复耗时填 300。',context:{references:[reference]}})
  const active = await app.request(path,{rule:'threshold'})
  assert.equal(active.rule,'threshold'); assert.deepEqual(mail.context.references,[reference])
  assert.deepEqual(await app.request('/mail'),[mail])
  const url = `${app.url}/#mail/${mail.id}`
  const entry = {commit,root,url,expires:new Date(expires),source:{artifactId,versionId},selected,reference,bytes,mail,active}
  writeFileSync(new URL('entry.json',import.meta.url),JSON.stringify(entry,null,2)+'\n')
  console.log(url,new Date(expires).toString())
} catch(e) { clearInterval(timer); await app.close(); throw e }
