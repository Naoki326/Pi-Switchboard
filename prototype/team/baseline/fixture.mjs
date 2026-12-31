// Synthetic Desk, Mail[] and ReportData. No server, database or model required.
export const marker = '私信专用紫藤729'
export const finding = '灯罩接缝位于背光侧，正面光路无遮挡。'
const createdAt = '2026-01-01T08:00:00.000Z'
const endedAt = '2026-01-01T08:12:00.000Z'
const agents = ['星河','晨雾','白榆','霜月'].map((name,i) => ({id:i+1,name,role:['协调','设计','工程师','独立测试'][i],provider:'sample',model:'sample'}))
const agent = id => agents[id-1]
function task(id, goal, ownerAgentId) {
  return { id, goal, ownerAgentId, owner:agent(ownerAgentId).name, creator:'我', createdAt, projectId:null,
    cycle:0, acceptances:[], participantIds:[], consultations:[], agentId:null, priority:'普通',
    teamChanges:[{id,kind:'transfer',agentId:ownerAgentId,name:agent(ownerAgentId).name,note:'',createdAt,presetId:null}],
    context:'',criteria:'',acceptedAt:null,acceptedRunId:null,canceledAt:null,archivedAt:null,board:[],runs:[],reviews:[] }
}
function run(id, taskId, agentId, overrides={}) {
  return { id, taskId, agentId, executor:agent(agentId).name, role:agent(agentId).role, cycle:0, consultants:[],
    access:null,parentRunId:null,autonomous:true,collaborate:false,nextStep:null,assignment:null,status:'succeeded',
    revision:null,rejectedAt:null,resumedFrom:null,transferId:overrides.parentRunId ? null : taskId,replyTo:null,provider:'sample',model:'sample',cwd:null,
    lastActivity:null,question:null,sourceRunId:null,startedAt:overrides.parentRunId?'2026-01-01T08:02:00.000Z':createdAt,endedAt,output:'',error:null,sessionId:null,...overrides }
}
const a = task(11,'甲 · 核对灯罩光路',3)
a.runs = [run('report-a',11,3,{output:'灯罩核对记录'})]
const b = task(12,'乙 · 整理港口图纸',2)
b.participantIds = [3]
b.teamChanges.push({id:14,kind:'join',agentId:3,name:'白榆',note:'',createdAt,presetId:null})
const c = task(13,'丙 · 调查塔身稳定性',1)
c.runs = [run('round-c',13,1,{nextStep:'汇总底座和风载调查',collaborate:true,consultants:[agent(3),agent(4)],endedAt:'2026-01-01T08:01:00.000Z'})]
c.reviews = [run('wind',13,3,{parentRunId:'round-c',autonomous:false,assignment:'调查风载变化',status:'running',endedAt:null}),
  run('base',13,4,{parentRunId:'round-c',autonomous:false,assignment:'检查底座',output:'底座已固定。'})]
export const desk = { agents, tasks:[a,b,c], lab:false, projects:[] }
export const mail = [{id:71,replyTo:null,taskId:null,runId:null,fromId:null,fromName:'我',agentId:3,toName:'白榆',provider:'sample',model:'sample',question:'单独确认灯塔代号',answer:marker,status:'succeeded',createdAt,sessionId:null,error:null}]
export const api = {desk, mail}
for (const t of desk.tasks) for (const r of [...t.runs,...t.reviews]) {
  api[`runs/${r.id}/report`] = {output:r.id==='report-a'?`# 灯罩核对记录\n\n## 核对结论\n\n${finding}\n\n## 依据\n\n对照正视图和剖面图，接缝未进入出光口。`:r.output,evidence:'',available:false,events:[],hasArtifact:false}
}
