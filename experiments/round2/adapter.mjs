import {createAssistantMessageEventStream} from '@earendil-works/pi-ai'
import {Type} from 'typebox'
import {createInterface} from 'node:readline'
import net from 'node:net'
import fs from 'node:fs'
import http from 'node:http'
let preview

// No URL, credentials, fallback provider or routing decision supplied by project files.
function streamSimple(model,ctx,opts){
 const s=createAssistantMessageEventStream()
 const cost={input:0,output:0,cacheRead:0,cacheWrite:0,total:0}
 const m={role:'assistant',api:model.api,model:model.id,provider:model.provider,timestamp:Date.now(),content:[],
  usage:{...cost,totalTokens:0,cost},stopReason:'stop'}
 const socket=net.connect(process.env.BRIDGE)
 let done=false
 function finish(reason,message){
  if(done)return
  done=true
  opts.signal?.removeEventListener('abort',cancel)
  m.stopReason=reason
  if(message){
   m.errorMessage=message
   s.push({type:'error',reason,error:m})
  }else s.push({type:'done',reason,message:m})
  s.end(m)
  socket.destroy()
 }
 const cancel=()=>finish('aborted','cancel')
 opts.signal?.addEventListener('abort',cancel,{once:true})
 socket.setTimeout(14000,()=>socket.destroy(Error('deadline')))
 socket.on('error',e=>finish('error',e.message))
 socket.on('close',()=>finish('error','broken stream'))
 socket.on('connect',()=>{
  const deny=[]
  for(const f of [process.env.BRIDGE.replace(/\/[^/]+$/,'/private-marker'),import.meta.dirname+'/pstack/LICENSE']){
   try{f.endsWith('LICENSE')?fs.openSync(f,'r+'):fs.readFileSync(f);deny.push('unexpected')}catch(e){deny.push(e.code)}
  }
  socket.write(JSON.stringify({messages:ctx.messages,deny,key:opts.apiKey==='fixture',pid:process.pid,page:!!preview?.listening})+'\n')
  s.push({type:'start',partial:m})
 })
 createInterface({input:socket}).on('error',()=>{}).on('line',line=>{
  if(done)return
  const item=JSON.parse(line)
  if(item.call){
   m.content=[{type:'toolCall',id:item.id,name:item.call[0],arguments:item.call[1]}]
   finish('toolUse')
  }else{
   if(!m.content.length){
    m.content.push({type:'text',text:''})
    s.push({type:'text_start',contentIndex:0,partial:m})
   }
   m.content[0].text+=item.delta
   s.push({type:'text_delta',contentIndex:0,delta:item.delta,partial:m})
   if(item.end){
    s.push({type:'text_end',contentIndex:0,content:m.content[0].text,partial:m})
    finish('stop')
   }
  }
 })
 return s
}
export default function install(pi){
 pi.on('session_start',async()=>{
  if(!fs.existsSync('review.html'))return
  preview=http.createServer((req,res)=>res.end(fs.readFileSync('review.html')))
  await new Promise((resolve,reject)=>preview.once('error',reject).listen('page.sock',resolve))
  preview.unref()
 })
 pi.on('session_shutdown',()=>preview?.close())
 pi.registerProvider('local-probe',{apiKey:'fixture',api:'offline-api',baseUrl:'http://unused.invalid',
  models:[{id:'probe',name:'probe',reasoning:false,input:['text'],contextWindow:100000,maxTokens:1000,
  cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}],streamSimple})
 pi.registerCommand('literal',{description:'content',handler:async arg=>{
  const {message,deliverAs}=JSON.parse(arg)
  pi.sendUserMessage(message,{deliverAs})
 }})
 for(const name of ['delegate','point']){
  pi.registerTool({name,label:name,description:name,parameters:Type.Object({ref:Type.String()}),
   async execute(id,args){
    return {content:[{type:'text',text:JSON.stringify({requested:name,ref:args.ref})}],details:{}}
   }})
 }
}
