import fs from 'node:fs'
import {execFileSync} from 'node:child_process'
import assert from 'node:assert/strict'
import {out,hash} from './box.mjs'
const files=['desktop-02-depart','desktop-03-walk','desktop-04-arrive'].map(x=>'deliverables/hall/'+x+'.png')
const ff=args=>execFileSync('ffmpeg',['-nostdin','-v','error','-y',...args],{timeout:18000,maxBuffer:30e6})
const frames=buf=>{
 const size=680*430*3/2
 assert.equal(buf.length,size*30)
 return Array.from({length:30},(_,i)=>hash(buf.subarray(i*size,(i+1)*size)))
}
export function assemble(){
 const catalog={}
 for(const [revision,sources] of [['R1',files.slice(0,2)],['R2',files.slice(1).reverse()]]){
  const inputs=sources.flatMap(f=>['-loop','1','-framerate','10','-t','2','-i',f])
  const graph=omit=>[0,1].map(i=>'['+i+':v]scale=680:430,format=yuv420p'+(i===omit?',drawbox=color=black:t=fill':'')+'[v'+i+'];').join('')+'[v0][v1]xfade=transition=fade:duration=1:offset=1,format=yuv420p'
  const file=out+'/'+revision+'.webm'
  const build=[...inputs,'-filter_complex',graph(-1),'-c:v','libvpx-vp9','-lossless','1','-threads','2',file]
  ff(build)
  const raw=['-pix_fmt','yuv420p','-f','rawvideo','-']
  const decoded=frames(ff(['-i',file,...raw]))
  const render=i=>frames(ff([...inputs,'-filter_complex',graph(i),...raw]))
  assert.deepEqual(decoded,render(-1))
  const variants=[render(0),render(1)]
  const clips=sources.map(path=>({path,sha:hash(fs.readFileSync(path))}))
  const map=decoded.map((_,i)=>clips.filter((c,j)=>variants[j][i]!==decoded[i]).map(c=>c.path))
  assert.deepEqual(map[15],sources)
  assert.equal(map[0].length,1)
  assert.equal(map[29].length,1)
  const video=fs.readFileSync(file)
  const receipt={artifact:'hall',revision,task:revision==='R1'?'剪样':'重剪',parent:revision==='R1'?null:'R1',rate:10,
    sha:hash(video),clips,decoded,map,ffmpeg:build.with(-1,revision+'.webm')}
  console.log('cut',revision,receipt.sha,'decoded matches render; contributions at 0,15,29',map[0],map[15],map[29])
  fs.writeFileSync(out+'/'+revision+'.json',JSON.stringify(receipt,null,2))
  catalog[revision]={...receipt,src:'data:video/webm;base64,'+video.toString('base64')}
 }
 return pageData(catalog,out)
}

export function pageData(catalog,dir){
 const csv=fs.readFileSync('docs/evidence/artifact-reader/AR-18/reopen-b7.csv','utf8')
 const rows=csv.trim().split(/\r?\n/).slice(1).map((line,i)=>{
  const [build,width,round,index,cold,open,recover]=line.split(',')
  return {row:i+2,build,width,round,index,cold,open:+open,recover:+recover}
 })
 const table={artifact:'reopen',revision:'B7',sha:hash(csv),rows,csv}
 const originals=Object.fromEntries(files.map(f=>[f,'data:image/png;base64,'+fs.readFileSync(f).toString('base64')]))
 const payload=JSON.stringify({catalog,table,originals})
 const html=fs.readFileSync(import.meta.dirname+'/review.html','utf8').replace('/*DATA*/',()=>payload)
 fs.writeFileSync(dir+'/review.html',html)
 return {html,catalog,table,csv}
}
