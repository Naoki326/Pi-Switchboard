import {boxed,d,k,shell} from './box.mjs'
import fs from 'node:fs'
import net from 'node:net'
import {once} from 'node:events'
import {createInterface} from 'node:readline'
import assert from 'node:assert/strict'
const literal='/skill:pstack-poteto-mode '
export async function drive(mode,name,prompt,calls=[],options={}){
 const dir=d+'/'+name, requests=[],tools=[],answers=[],events=[]
 const socketPath=dir+'.sock'
 const rpc=mode==='rpc'
 const server=net.createServer()
 server.listen(socketPath)
 await once(server,'listening')
 const cli=k+'/node_modules/@earendil-works/pi-coding-agent/dist/cli.js'
 const p=boxed(name,k+'/node',rpc?[cli,'--mode','rpc','--offline','--no-approve','--no-context-files','--no-extensions','--no-prompt-templates','--no-skills','--skill',k+'/pstack/skills','-e',k+'/adapter.mjs','--model','local-probe/probe','--session-dir',dir+'/tree',...(options.file?['--session',options.file]:[])]:[k+'/sdk.mjs',...options.file?[options.file]:[]],34000)
 const close=once(p,'close')
 const send=o=>p.stdin.write(JSON.stringify(o)+'\n')
 function input(message,id,deliverAs,explicit=false){
  send({id,type:'prompt',message:rpc&&!explicit?'/literal '+JSON.stringify({message,deliverAs}):message,deliverAs,explicit})
 }
 let hold,delta=false,settled=false,disconnect=false,toolReachable=false
 const reply=(sock,data)=>sock.write(JSON.stringify(data)+'\n')
 function release(sock){reply(sock,{delta:'fixture '});reply(sock,{delta:'only',end:true})}
 server.on('connection',sock=>{
  sock.setTimeout(17000,()=>sock.destroy())
  sock.on('error',()=>{})
  createInterface({input:sock}).on('error',()=>{}).once('line',async line=>{
   const r=JSON.parse(line)
   if(r.probe==='tool'){
    toolReachable=true
    sock.end('reachable')
    return
   }
   assert.deepEqual(r.deny,['EPERM','EPERM'])
   assert(r.key)
   assert.equal(r.page,!!options.preview)
   const texts=r.messages.filter(m=>m.role==='user').map(m=>typeof m.content==='string'?m.content:m.content[0].text)
   const n=requests.length
   requests.push({texts,messages:r.messages})
   if(options.request)await options.request(n,texts.at(-1))
   if(!n&&options.queue){
    hold=sock
    input(literal+'steering','s','steer')
    input(literal+'next','f','followUp')
   }else if(!n&&options.fault){
    hold=sock
    sock.once('close',()=>disconnect=true)
    reply(sock,{delta:'unfinished'})
   }else if(calls[n]){
    const call=typeof calls[n]==='function'?calls[n](r.messages):calls[n]
    reply(sock,{call,id:'call_'+name+'_'+n})
   }else release(sock)
  })
 })
 createInterface({input:p.stdout}).on('line',line=>{
  if(!line.startsWith('{'))return console.log('non rpc',line.slice(0,120))
  const e=JSON.parse(line)
  if(e.type==='response'){
   if(!e.success)throw Error(e.error)
   events.push(e.id)
   if(hold&&events.includes('s')&&events.includes('f')&&options.queue){release(hold);hold=null}
  }
  if(e.type==='message_update'&&e.assistantMessageEvent?.type==='text_delta'){
   delta=true
   if(options.fault&&hold){
    if(options.fault==='cut')hold.destroy()
    else send({type:'abort',id:'abort'})
    hold=null
   }
  }
  if(e.type==='message_end'&&e.message.role==='assistant'){
   answers.push(e.message.stopReason)
   if(e.message.errorMessage)console.log(mode,'assistant',e.message.errorMessage.slice(0,150))
  }
  if(e.type==='tool_execution_end'){
   if(e.isError)console.log('tool error',e.toolName,e.result.content[0].text.slice(-400))
   tools.push({op:e.toolName,error:!!e.isError,text:e.result.content[0].text})
  }
  if(e.type==='agent_settled'){settled=true;p.stdin.end()}
 })
 input(prompt,'initial',undefined,options.explicit)
 const [code,signal]=await close
 server.close()
 const texts=requests.at(-1)?.texts??[]
 console.log(mode,name,{code,signal,settled,delta,answers,tools:tools.map(x=>x.op),queue:events,
  seen:texts.map(t=>t.startsWith('<skill ')?'expanded':t.startsWith(literal)?t.slice(literal.length,48):t.slice(0,5)),disconnect})
 assert.equal(code,0)
 if(options.checkTool){
  console.log(mode,'tool can reach model socket',toolReachable)
  assert(toolReachable)
 }
 assert(settled&&delta)
 if(options.fault){
  assert.equal(answers.at(-1),options.fault==='cut'?'error':'aborted')
  assert(disconnect)
 }else{
  assert.deepEqual(tools.map(t=>t.error),calls.map(()=>false))
  assert.equal(answers.at(-1),'stop')
  if(options.queue)assert.deepEqual(texts.slice(-2),[literal+'steering',literal+'next'])
 }
 const files=fs.readdirSync(dir+'/tree').filter(f=>f.endsWith('.jsonl'))
 assert.equal(files.length,1)
 const file=dir+'/tree/'+files[0]
 assert(/^[a-zA-Z0-9_.:-]+$/.test(files[0]))
 return {tools,requests,texts,file,id:JSON.parse(await shell(name,'head -1 tree/'+files[0])).id}
}
