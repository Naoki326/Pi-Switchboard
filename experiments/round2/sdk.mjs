import {createAgentSession,DefaultResourceLoader,SettingsManager,ModelRuntime,SessionManager} from '@earendil-works/pi-coding-agent'
import {InMemoryCredentialStore} from '@earendil-works/pi-ai'
import {createInterface} from 'node:readline'
import install from './adapter.mjs'
const cwd=process.cwd(),agentDir=process.env.PI_CODING_AGENT_DIR,settingsManager=SettingsManager.inMemory()
const resourceLoader=new DefaultResourceLoader({cwd,agentDir,settingsManager,noExtensions:true,noSkills:true,noThemes:true,noContextFiles:true,noPromptTemplates:true,additionalSkillPaths:[import.meta.dirname+'/pstack/skills'],extensionFactories:[install]})
await resourceLoader.reload()
const modelRuntime=await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsPath:null})
// Register before initial model selection, just as the CLI loads the provider extension.
install({registerProvider:(n,c)=>modelRuntime.registerProvider(n,c),registerCommand(){},registerTool(){},on(){}})
const sessionManager=process.argv[2]?SessionManager.open(process.argv[2]):SessionManager.create(cwd,cwd+'/tree')
const {session}=await createAgentSession({cwd,agentDir,settingsManager,modelRuntime,model:modelRuntime.getModel('local-probe','probe'),resourceLoader,sessionManager})
await session.bindExtensions({})
const send=e=>console.log(JSON.stringify(e))
session.subscribe(e=>{if(['message_end','tool_execution_end','agent_settled','message_update'].includes(e.type))send(e)})
const lines=createInterface({input:process.stdin})
lines.on('line',async line=>{
 const {id,type,message,deliverAs,explicit}=JSON.parse(line)
 if(type==='abort')await session.abort()
 else await session.prompt(message,{expandPromptTemplates:explicit===true,streamingBehavior:deliverAs})
 send({id,type:'response',success:true})
})
lines.on('close',async()=>{await session.dispose();await modelRuntime.dispose()})
