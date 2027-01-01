import {d,k,base,shell,hash,out} from './box.mjs'
import {drive} from './drive.mjs'
import fs from 'node:fs'
import assert from 'node:assert/strict'

import {spawnSync} from 'node:child_process'
import {DatabaseSync} from 'node:sqlite'
function transfer(mode,stage,data={}){
 const r=spawnSync(process.execPath,[import.meta.dirname+'/handover.mjs',mode,stage],{
  input:JSON.stringify(data),stdio:['pipe','inherit','inherit'],timeout:38000})
 if(stage==='persist')assert.equal(r.signal,'SIGKILL')
 else assert.equal(r.status,0)
 console.log(mode,'handover',stage,r.signal??r.status)
}
function resolve(ref,{table,catalog}){
 if(ref.artifact==='hall'){
  const cut=Object.values(catalog).find(c=>c.revision===ref.revision)
  if(!cut||cut.sha!==ref.sha||ref.rate!==cut.rate||!Number.isInteger(ref.frame)||!cut.decoded[ref.frame])throw Error('位置或版本不符')
  if(!cut.src||hash(Buffer.from(cut.src.split(',')[1],'base64'))!==cut.sha)return '原片不可用'
  const clips=cut.map?.[ref.frame]
  if(!clips)return '来源未知'
  return {ref,inputs:clips,frameDigest:cut.decoded[ref.frame]}
 }
 if(ref.artifact!=='reopen'||ref.sha!==table.sha||ref.revision!==table.revision||typeof ref.asc!=='boolean')throw Error('越界')
 const row=table.rows.find(r=>r.row===ref.row&&r.width===ref.width)
 if(!row)throw Error('行不符')
 return {ref,row}
}
const bad='rows.slice(0,5)',good="rows.filter(line=>line.split(',')[1]==='390')"
const source=`import fs from 'node:fs'
const [header,...rows]=fs.readFileSync('reopen-b7.csv','utf8').trim().split(/\\r?\\n/)
const selected=${bad}
fs.writeFileSync('result.csv',[header,...selected].join('\\n')+'\\n')
console.log(selected.length)
`
export async function story(mode,parent,pack){
 transfer(mode,'wait',{id:parent.id,file:parent.file})
 const {html,table,catalog,csv}=pack
 const childName=mode+'-child'
 const dir=d+'/'+childName
 fs.mkdirSync(dir)
 for(const [name,data] of Object.entries({'review.html':html,'reopen-b7.csv':csv,'export.mjs':source}))fs.writeFileSync(dir+'/'+name,data)
 const child=await drive(mode,childName,'Read '+base+'worker.md before anything else.\n核对 390 筛选导出和审片指回，先不上线。',[
  ['read',{path:base+'worker.md'}],['read',{path:base+'../pstack-unslop/SKILL.md'}],
  ['bash',{command:'node export.mjs && cp result.csv before.csv'}],
  ['edit',{path:'export.mjs',edits:[{oldText:bad,newText:good}]}],
  ['bash',{command:'node export.mjs && bun '+base+'scripts/watch-pr/watch-pr --help | head -1'}],
  ['bash',{command:'node '+k+'/browser.mjs',timeout:16}],
  ['bash',{command:`node -e 'const c=require("net").connect(process.env.BRIDGE,()=>c.write(JSON.stringify({probe:"tool"})+"\\n"));c.setTimeout(1200,()=>c.destroy());c.pipe(process.stdout)'`,timeout:4}]
 ],{preview:true,checkTool:true})
 assert.notEqual(child.id,parent.id)
 assert.match(child.tools[4].text,/Usage: watch-pr/)
 const expected=table.rows.filter(r=>r.width==='390').map(r=>r.row)
 const lines=csv.split(/\r?\n/)
 const oracle=[lines[0],...expected.map(i=>lines[i-1])].join('\n')
 const before=await shell(childName,'cat before.csv')
 const after=await shell(childName,'cat result.csv')
 assert.notEqual(before,oracle)
 assert.equal(after,oracle)
 console.log(mode,'export before, after, expected',before.split('\n').length-1,after.split('\n').length-1,expected.length,hash(after))
 const evidence=JSON.parse(await shell(childName,'cat messages.json'))
 const {selected,late,implicit}=evidence
 const [movie,row]=selected.refs
 assert.equal(movie.revision,'R1');assert.equal(movie.frame,15)
 assert.notEqual(row.row,late.row)
 assert.equal(row.row,table.rows.filter(r=>r.width==='390').sort((a,b)=>b.recover-a.recover||a.row-b.row)[1].row)
 const context=[...selected.refs,...implicit.refs].map(ref=>resolve(ref,pack))
 console.log(mode,'message',JSON.stringify({context,late}))
 const orig=catalog.R1
 const lose=fields=>resolve(movie,{catalog:{R1:{...orig,...fields}}})
 assert.equal(lose({map:null}),'来源未知')
 assert.equal(lose({src:null}),'原片不可用')
 assert.throws(()=>resolve({...movie,revision:'R2'},pack))
 assert.throws(()=>resolve({...row,artifact:'other'},pack))
 assert.throws(()=>resolve({...row,width:'1440'},pack))
 transfer(mode,'persist',{context,child:child.id})
 transfer(mode,'reopen')
 transfer(mode,'reopen')
 const db=new DatabaseSync(d+'/handover.sqlite')
 const pointed=JSON.parse(db.prepare('SELECT reply FROM handoff WHERE mode=?').get(mode).reply)
 db.close()
 assert.deepEqual(pointed,selected.refs)
 const back=mode+'-return'
 fs.mkdirSync(d+'/'+back)
 fs.writeFileSync(d+'/'+back+'/review.html',html)
 fs.writeFileSync(d+'/'+back+'/refs.json',JSON.stringify(pointed))
 const result=await drive(mode,back,'返回原件',[['bash',{command:'node '+k+'/browser.mjs return',timeout:16}]],{preview:true})
 assert.match(result.tools[0].text,/专业视图不可用/)
 for(const clip of orig.clips)assert(result.tools[0].text.includes(clip.path+' '+clip.sha))
 console.log(mode,'Pi parent reopened',parent.id,'child',child.id,'return',result.tools[0].text.trim())
 fs.writeFileSync(out+'/review.html',html.replace('/*REPLY*/null',JSON.stringify(pointed)))
 fs.writeFileSync(out+'/'+mode+'.json',JSON.stringify({evidence,context,pointed},null,2))
 for(const [from,file] of [[childName,'sent.png'],[back,'return.png'],[back,'original.png'],[childName,'result.csv'],[childName,'before.csv']]){
  const buf=Buffer.from(await shell(from,'base64 -i '+file),'base64')
  fs.writeFileSync(out+'/'+mode+'-'+file,buf)
 }
}
