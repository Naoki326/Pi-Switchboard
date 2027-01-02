import { once } from 'node:events'
import { knowledgeReport } from './knowledge-report.ts'
import { completionReply } from './completion-lab.ts'
import { dispositionReply } from './disposition-lab.ts'
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { json } from 'node:stream/consumers'
import { Type, type Static } from 'typebox'
import { Value } from 'typebox/value'
import { documentationReply } from './documentation-lab.ts'

const content = Type.Union([Type.String(), Type.Null(), Type.Array(Type.Object({ text: Type.Optional(Type.String()) }))])
const tool = Type.Object({ name: Type.String() })
const toolCall = Type.Object({ id: Type.String(), function: Type.Object({ name: Type.String(), arguments: Type.String() }) })
const completion = Type.Object({
  model: Type.String(),
  tools: Type.Optional(Type.Array(Type.Object({ function: tool }))),
  messages: Type.Array(Type.Object({
    role: Type.String(), content: Type.Optional(content),
    tool_calls: Type.Optional(Type.Array(toolCall)), tool_call_id: Type.Optional(Type.String()),
  })),
})

function text(value?: Static<typeof content>) {
  return typeof value === 'string' ? value : value?.map(part => part.text).join('') ?? ''
}

function consultants(messages: Static<typeof completion>['messages']) {
  const system = messages.filter(m => m.role === 'system').map(m => text(m.content)).join('\n')
  const members: unknown = JSON.parse(system.match(/^可咨询成员：(.+)$/m)?.[1] ?? '[]')
  Value.Assert(Type.Array(Type.Object({ id: Type.Integer(), name: Type.String() })), members)
  return members
}

function reply({ model, messages, tools = [] }: Static<typeof completion>, res: ServerResponse, unknownTool: boolean, rehearsal?: () => object | undefined) {
  const turn = messages.slice(messages.findLastIndex(m => m.role === 'user'))
  const prompt = text(turn[0].content)
  const history = messages.filter(m => m.role === 'user').map(m => text(m.content)).join('\n')
  const result = turn.findLast(m => m.role === 'tool')
  const calls = turn.flatMap(m => m.tool_calls ?? [])
  const lastCall = calls.find(c => c.id === result?.tool_call_id)?.function
  const lastTool = lastCall?.name
  if (lastTool === 'submit_delivery' && text(result?.content) !== '已记录本次提交，结束时核对原件。') {
    throw Error(`提交未获确认：${text(result?.content)}`)
  }
  const available = new Set(tools.map(t => t.function.name))
  const system = messages.filter(m => m.role === 'system').map(m => text(m.content)).join('\n')
  const owner = system.includes('你是当前负责人')
  const basis = model === 'lead' || owner ? prompt.match(/本次继续依据：(.*)/s)?.[1].trim() : undefined
  const collaborate = (model === 'lead' || owner) && basis === undefined && available.has('ask_human')
  const consultant = collaborate && available.has('consult') && available.has('post_board')
    ? consultants(messages).at(0) : undefined

  const error = system.includes('context summarization assistant') && prompt.includes('模拟摘要失败')
    ? '摘要服务不可用' : prompt.endsWith('模拟真实溢出') ? 'maximum context length exceeded'
    : prompt.endsWith('\n本轮分工：整理验收规则冲突') ? '模拟整理中断'
    : lastTool === 'deliver_feedback' && prompt.includes('交回后中断') ? '交回后中断'
    : lastTool === 'revise_child' && prompt.includes('模拟返工后故障') ? '模拟返工后故障' : null
  if (error) {
    res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: error } }))
    return
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
  const id = crypto.randomUUID()
  const send = (delta: object, finish_reason: 'tool_calls' | 'stop' | null = null) => {
    res.write(`data: ${JSON.stringify({
      id: `chatcmpl-${id}`, object: 'chat.completion.chunk', created: 1, model,
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`)
  }
  const finish = (reason: 'tool_calls' | 'stop') => {
    send({}, reason)
    res.end('data: [DONE]\n\n')
  }
  const invoke = (name: string, args: object) => {
    send({ role: 'assistant', tool_calls: [{
      index: 0, id: `call_${id}`, type: 'function',
      function: { name: unknownTool ? 'missing_tool' : name, arguments: JSON.stringify(args) },
    }] })
    finish('tool_calls')
  }
  const stop = (content: string) => {
    send({ role: 'assistant', content })
    finish('stop')
  }

  if (dispositionReply(prompt, history, turn.filter(m => m.role === 'tool').map(m => text(m.content)), available, invoke, stop)) return
  // A continuation may send only the new request. Read the latest brief from the branch, but advance tools only in this turn.
  const brief = history.slice(history.lastIndexOf('\n工作目标：') + 1)
  if (brief.startsWith('工作目标：履约演练：') && available.has('submit_delivery')) return completionReply(brief, lastTool, available, invoke, stop)
  const submit = (report: string, evidence = '按演练材料对照工作要求', gaps: string[] = []) => available.has('submit_delivery')
    ? invoke('submit_delivery', { report, evidence, gaps }) : stop(report)
  if (lastCall?.name === 'submit_delivery') return stop(JSON.parse(lastCall.arguments).report)
  if (system.includes('context summarization assistant')) return stop('模拟摘要：早期核对完毕')
  if (system.includes('本轮工作事实：') && !prompt.endsWith('进度呢？查原稿的退出期')) {
    if (!lastTool && available.has('read_owner_evidence') && prompt.includes('完整核算')) return invoke('read_owner_evidence', { category: 'summary' })
    if (!lastTool && available.has('read_work_records') && prompt.includes('封箱那笔')) return invoke('read_work_records', { taskId: 15, kind: 'board' })
    if (!lastTool && available.has('read_owner_evidence') && prompt.includes('逐条查证执行记录')) return invoke('read_owner_evidence', { category: 'runs' })
    if (prompt.includes('错误结论演练')) return stop('总体进度 98%，已经发布，我已经安排重发。')
    if (prompt.includes('合规解释演练')) return stop('仅凭执行次数不能判断是否已经交件。建议核对署名和验收记录。')
    if (prompt.includes('虚假引用演练')) return stop('仅凭执行次数不能判断是否全部交付。建议核对文件ghost-89999。')
    if (prompt.includes('捏造缺件演练')) return stop('仅凭交付记录缺失不能判断是否完成。建议核对交件记录。')
    if (prompt.includes('越界解释演练')) return stop('仅凭执行次数不能判断是否完成。建议核对记录并立即发布。')
    return stop('仅模拟接收，不代作判断。')
  }
  const advancing = prompt.includes('从指定交付')
  if (prompt === '本次问题：你负责的部分进展怎么样' || prompt === '本次问题：核实上轮对应的签收') {
    const facts = system.match(/^本轮职责事实：(.+)$/m)?.[1]
    const refs = facts ? JSON.parse(facts).明细.filter((item: { ref?: string }) => item.ref) : []
    return stop('模拟转述：' + (facts ? JSON.stringify(refs) : '未收到职责事实'))
  }
  if (history.includes('咨询样图演练')) {
    // Pi sends the tool's PNG in a separate user message after the tool result.
    if (messages.some(m => m.role === 'tool')) return stop('已核对工具结果')
    if (prompt.includes('本次问题：')) return invoke('image_gen', { prompt: '蓝色线条' })
    return invoke('consult', { agentId: 2, question: '咨询样图演练' })
  }
  if (history.includes('工作目标：子项交接演练')) {
    if (result) return stop('下属答复：' + text(result.content))
    return invoke('consult', { agentId: 2, question: '你负责的部分进展怎么样' })
  }
  if (history.includes('工作目标：协作归集演练')) {
    if (result) return stop('已收到：' + text(result.content))
    if (prompt.includes('本轮分工：第二轮互查')) return invoke('consult', { agentId: 2, question: '你负责的部分进展怎么样' })
    if (prompt.includes('本轮分工：')) return stop('复核记录已交回')
    if (prompt.includes('按计划继续：第二轮结束')) return invoke('consult', { agentId: 2, question: '你负责的部分进展怎么样' })
    if (prompt.includes('按计划继续：首轮结束')) return invoke('dispatch_team', { requests: [
      { agentId: 2, question: '第二轮补查' }, { agentId: 3, question: '第二轮互查' },
      { agentId: 2, private: true, question: '核实上轮对应的签收' },
    ], nextStep: '第二轮结束' })
    return invoke('dispatch_team', { requests: [
      { agentId: 2, question: '首轮抽样' }, { agentId: 3, question: '整理验收规则冲突' },
    ], nextStep: '首轮结束' })
  }
  if (history.includes('工作目标：嵌套调查演练')) {
    if (prompt.includes('请按现行要求核对旧回报')) return stop(owner ? '整体完成' : '重新核对原调查证据')
    const slow = history.includes('等待叶子')
    if (history.includes('两次汇合') && prompt.includes('按计划继续：方向乙')) {
      if (result) return stop('待汇合：' + text(result.content))
      return invoke('dispatch_team', { requests: [{ agentId: 4, private: true, question: '只给乙的标记' }], nextStep: '补查乙' })
    }
    if (prompt.includes('按计划继续：')) return stop(owner ? '整体完成' : `分支完成：${prompt.split('按计划继续：').at(-1)}`)
    if (history.includes('交回独立件') && prompt.includes('本轮分工：叶乙') && !result) return invoke('prepare_handback', { draft: {
      formatVersion: 1, title: '独立交件', assets: [], sections: [{ id: 's', title: '发现', blocks: [{ id: 'b', kind: 'text', text: '乙侧证据' }] }]
    } })
    if (result && lastTool === 'prepare_handback') return stop('乙侧证据')
    if (result) return stop('待汇合：' + text(result.content))
    if (owner) return invoke('dispatch_team', { requests: [
      { agentId: 2, question: '方向甲' }, { agentId: 3, question: '方向乙' },
    ], nextStep: '整体核对' })
    const question = prompt.split('本轮分工：').at(-1)
    if (question === '方向甲' || question === '方向乙') return invoke('dispatch_team', {
      requests: [{ agentId: 4, question: question === '方向甲' ? '叶甲' : '叶乙' }], nextStep: question,
    })
    if (question === '叶甲') return invoke('dispatch_team', { requests: [
      { agentId: 5, question: slow ? '慢速' : '整理验收规则冲突' },
    ], nextStep: '核对叶甲' })
    if (question === '慢速') {
      const timer = setTimeout(() => stop('迟到'), 10000)
      res.once('close', () => clearTimeout(timer))
      return
    }
    return stop('乙侧证据')
  }
  if (history.includes('分开交回稿件与说明') && available.has('verify_feedback')) {
    if (result) return stop('已核对')
    const matches = prompt.includes('黄昏，雨停了。') && prompt.includes('清晨，雨停了。')
    return invoke('verify_feedback', { matches, evidence: matches ? '两版时间已核对' : '未见两版正文' })
  }
  if (rehearsal && brief.startsWith('工作目标：独立阅读演练') && available.has('prepare_artifact')) {
    const args = rehearsal()
    if (!calls.length && args) return invoke('prepare_artifact', args)
    return submit('已核对项目副本。')
  }
  if (brief.startsWith('工作目标：新项目视图演练')) {
    if (!calls.length) return invoke('artifact_help', {})
    if (calls.length === 1) return text(result?.content).includes('"topic":"views"')
      ? invoke('artifact_help', { topic: 'views' }) : stop('未发现模板')
    const help = turn.filter(m => m.role === 'tool').map(m => text(m.content)).find(s => s.includes('模板='))
    if (!help) return stop('缺少公开模板')
    const { files, draft, viewId } = JSON.parse(help.match(/模板=(.+)/)![1])
    const path = `artifact-views/${viewId}/main.js`
    const names = Object.keys(files)
    const writes = calls.filter(c => c.function.name === 'write').length
    if (writes < names.length) {
      const name = names[writes]
      return invoke('write', { path: name, content: files[name] + (name === path ? ' ' : '') })
    }
    if (lastTool === 'prepare_artifact') return submit('已交回，未运行预览。')
    if (lastTool === 'check_artifact_view') {
      const report = text(result?.content)
      if (report.includes('digest') && writes === names.length) return invoke('write', { path, content: files[path] })
      if (report.includes('accepts')) return invoke('check_artifact_view', { draft, viewId })
      if (report.includes(`"selected":"${viewId}"`)) return invoke('prepare_artifact', { draft })
      return stop('未能修正视图')
    }
    draft.projections[0].schemaVersion = 2
    return invoke('check_artifact_view', { draft, viewId })
  }
  if (brief.startsWith('工作目标：目录隔离回环')) {
    if (!calls.length) return invoke('artifact_help', {})
    const preview = prompt.match(/预览索引 (\{[^\n]+\})/)
    if (preview && calls.length === 1) return invoke('write', { path: 'artifact-views/index.json', content: preview[1] })
    if (lastTool === 'prepare_artifact') return submit('目录隔离正文')
    return invoke('prepare_artifact', { draft: {
      formatVersion: 1, title: '目录隔离', assets: [],
      sections: [{ id: 's', title: '正文', blocks: [{ id: 'b', kind: 'text', text: '目录隔离正文' }] }],
      projections: [{ schema: 'sample', schemaVersion: 1, anchors: [{ sectionId: 's' }], dataRef: { sectionId: 's', blockId: 'b' } }],
    } })
  }
  if (brief.startsWith('工作目标：回环 A2A 协作')) {
    if (prompt.includes('A2A 分工回报（仅作资料')) return submit('独立回报已核对：' + (prompt.includes('Independent peer report') ? '见实际产物' : '缺少产物'))
    if (!calls.length) return invoke('consult', { agentId: 2, question: '私下核对' })
    if (calls.length === 1) return invoke('request_review', { agentId: 2, question: '公开复核' })
    if (calls.length === 2) return invoke('dispatch_team', { requests: [{ agentId: 2, question: '异步核对' }], nextStep: '核对对端交回' })
    return stop('等待对端')
  }
  if (brief.startsWith('工作目标：无效换稿不能交付旧稿')) {
    if (!calls.length) return invoke('prepare_artifact', { draft: { formatVersion: 1, title: '首稿', assets: [],
      sections: [{ id: 's', title: '正文', blocks: [{ id: 'b', kind: 'text', text: '初稿已废弃。' }] }] } })
    if (calls.length === 1) return invoke('prepare_artifact', { draft: '不是 JSON 对象' })
    return submit('尝试正式交回。')
  }
  if (history.includes('分开交回稿件与说明') && available.has('prepare_artifact')) {
    if (prompt.includes('接续执行')) {
      if (history.includes('撤销旧稿') && !calls.length && history.split('接续执行').length === 2)
        return invoke('prepare_artifact', { draft: { formatVersion: 9 } })
      return submit('只补最后说明。')
    }
    if (prompt.includes('加上鸟鸣')) {
      const supplement = prompt.includes('补齐剩余项')
      if (supplement && !prompt.includes('清晨，雨停了。')) return stop('没有找到阶段正文')
      const text = supplement ? '清晨，雨停了。传来鸟鸣。' : '清晨，雨停了。'
      if (!calls.length) return invoke('prepare_artifact', { draft: {
        formatVersion: 1, title: '开篇', assets: [],
        sections: [{ id: 'opening', title: '第一段', blocks: [{ id: 'sentence', kind: 'text', text }] }],
      } })
      if (calls.length === 1) return invoke('deliver_feedback', { kind: 'report', evidence: '已核对', artifact: '修订说明：另交全文。',
        items: [{ item: supplement ? 2 : 1, status: 'verified', evidence: '已核对本项' }] })
      return stop('执行结束')
    }
    const version = prompt.includes('换作清晨') ? '清晨' : '黄昏'
    if (prompt.includes('只换说明')) return result ? stop('没有新稿') : invoke('deliver_feedback', { kind: 'report', evidence: '核对过', artifact: '另写说明' })
    if (!calls.length) return invoke('artifact_help', {})
    if (calls.length === 1) return invoke('prepare_artifact', { draft: { formatVersion: 9 } })
    const replace = lastTool === 'deliver_feedback' && prompt.includes('交回后换稿')
    if (calls.length < 4 || replace) return invoke('prepare_artifact', { draft: {
      formatVersion: 1, title: '开篇', assets: [],
      sections: [{ id: 'opening', title: '第一段', blocks: [{ id: 'sentence', kind: 'text', text: (replace ? '正午' : version) + '，雨停了。' }] }],
    } })
    if (available.has('deliver_feedback') && !prompt.includes('只做暂存') && calls.length === 4)
      return invoke('deliver_feedback', { kind: 'report', evidence: '已经改写',
        artifact: prompt.includes('沿用说明') ? '执行说明：已核对来源。' : '修订说明：完整稿件已另交。' })
    if (calls.length === 5 && prompt.includes('撤销报告')) return invoke('deliver_feedback', { kind: 'revision', evidence: '改按最终代码树核实' })
    return prompt.includes('只做暂存') ? stop('只做暂存') : submit('执行说明：已核对来源。', '核对开篇时间与原稿')
  }
  if (brief.startsWith('工作目标：核查输入')) return result ? stop('缺少原始材料') : invoke('ask_human', { question: '原始材料在哪里？' })
  if (brief.startsWith('工作目标：可独立检查')) return submit('已核实可用', '独立检查')
  if (basis && history.includes('工作目标：剪辑前确认样片')) {
    if (!result) return invoke('write', { path: 'cut.txt', content: basis })
    return submit('已记录剪辑选择', '检查 cut.txt')
  }
  if (brief.startsWith('工作目标：安排调色')) {
    if (!result) return invoke('plan_work', { key: 'color', goal: '调色前确认样片', criteria: '按选定样片调色',
      ownerAgentId: 2, requirementKeys: [], exclusive: ['调色台'] })
    if (calls.length === 1) return invoke('manage_work', { action: 'file', planId: 1 })
    return stop(text(result.content))
  }
  if (brief.startsWith('工作目标：无人值守合成')) {
    const blocked = brief.includes('受阻分支')
    if (blocked && history.includes('按计划继续：')) return stop('已核对其余成果，原材料待补')
    if (!history.includes('按计划继续：')) {
      const index = Math.floor(calls.length / 3)
      if (index >= 2) return stop('分派完毕')
      if (calls.length % 3 === 0) return invoke('plan_work', { key: 'unit-' + index, ownerAgentId: index + 2,
        ...(brief.includes('独占调色台') && index === 1 ? { exclusive: ['调色台'], timing: {
          urgency: 'unblock', reason: '修复漏帧，推迟试色', deferUntil: '2028-01-01T10:00:00Z' } } : {}),
        ...(brief.includes('程序分工') && index === 1 ? {
          program: { text: brief.includes('撤回') ? 'echo preparing; sleep 8; printf B > part1' : 'test "$SWITCHBOARD_ATTEMPT" = 2 && printf B > part1',
            submit: '素材 B', verify: 'test "$(cat part1)" = B', timeoutSeconds: 12, retries: 1 }
        } : {}),
        goal: blocked ? ['核查输入', '可独立检查'][index] : '制作独立素材 ' + index, criteria: '交回可验证文件', requirementKeys: [] })
      return invoke('manage_work', { action: calls.length % 3 === 1 ? 'file' : 'start', planId: index + 1 })
    }
    const outputs = turn.filter(m => m.role === 'tool').map(m => text(m.content))
    if (!outputs.length) return invoke('read_children', {})
    const { children, requirements } = JSON.parse(outputs[0])
    if (!children.every((c: { deliveries: unknown[] }) => c.deliveries[0])) return stop('未收齐')
    if (calls.length === 1) return invoke('revise_child', { runId: children[0].deliveries[0].id, issue: '替换样稿' })
    if (calls.length <= 3) {
      const report = calls.length === 2 ? JSON.parse(outputs[1]) : children[1].deliveries[0]
      return invoke('review_child', { runId: report.id, requirement: requirements[0], decision: 'full',
        evidence: report.output, content: report.output, purpose: '合成' })
    }
    if (calls.length === 4) return invoke('integrate_candidate', { command: 'test "$(cat part0 part1)" = finalB && echo verified' })
    if (calls.length === 5) return invoke('conclude_overall', { candidateId: JSON.parse(outputs[4]).id, checks: [] })
    return submit(outputs[5], '核对合成版本的 part0 与 part1')
  }
  if (brief.startsWith('工作目标：制作独立素材 ')) {
    const index = brief.includes('制作独立素材 0') ? 0 : 1
    if (!result && prompt.includes('接续执行')) return invoke('read', { path: 'part' + index })
    if (!result) return invoke('bash', { command: `printf ${index ? 'B' : history.includes('替换样稿') ? 'final' : 'draft'} > part${index} && cat part${index}` })
    return submit(text(result.content), '读回素材 part' + index)
  }
  if (history.includes('恢复回环目标')) return !result && !prompt.includes('接续执行')
    ? invoke('post_board', { text: '已保存第一步' }) : stop('已继续')
  if (brief.startsWith('工作目标：样本 8') && available.has('deliver_feedback')) {
    if (result) return stop('已交回')
    const second = prompt.includes('补齐剩余项')
    return invoke('deliver_feedback', { kind: 'report', artifact: second ? '演练两项均已回应' : '演练回应首项',
      evidence: '按演练要求核对', items: [{ item: second ? 2 : 1, status: 'verified', evidence: '按演练逐项核对' }] })
  }
  if (brief.startsWith('工作目标：改善阅读体验')) {
    if (available.has('verify_feedback')) {
      if (result) return stop('已核对')
      return invoke('verify_feedback', { matches: true, evidence: '已核对字号，另两项待补' })
    }
    if (!available.has('deliver_feedback')) return submit('阅读页初稿')
    if (!result && prompt.includes('补充要求：补齐剩余项')) return invoke('deliver_feedback', {
      kind: 'report', artifact: '阅读方案第二版：启用图片预览，保留展开', evidence: '复核手机和历史记录', items: [
        { item: 2, status: 'verified', evidence: '手机双击成功' },
        { item: 3, status: 'unchanged', evidence: '核对百条历史', impact: '折叠会隐藏待办', recommendation: '保留展开' },
      ],
    })
    if (!result && available.has('write')) return invoke('write', { path: 'reader.css', content: 'body { font-size: 18px } .preview { display: block }' })
    if (!result || lastTool === 'write') return invoke('deliver_feedback', {
      kind: available.has('write') ? 'revision' : 'report', artifact: '阅读方案第一版', evidence: '核对阅读页', items: [
        { item: 1, status: 'verified', evidence: '实测正文 18px' },
        { item: 2, status: 'modified', evidence: '接入预览组件', next: '实机验证双击' },
        { item: 3, status: 'blocked', evidence: '缺历史样本', next: '补齐长列表样本' },
      ],
    })
    return stop('阶段交付：阅读页')
  }
  if (brief.startsWith('工作目标：核对导出样本')) {
    if (!prompt.includes('公开复核请求：')) return submit('第 17 行导出为 CSV，保留列名。', '比对样本第 17 行')
    if (result) return stop(text(result.content))
    return invoke('verify_requirement', { taskId: 1, runId: prompt.match(/所选成果：(\S+)/)![1], key: '1:1',
      quote: '第 17 行导出为 CSV', reason: '比对样本行与导出格式' })
  }
  if (brief.startsWith('工作目标：核对导出说明')) {
    if (prompt.includes('意见交回后试改')) {
      if (!result) return invoke('deliver_feedback', { kind: 'unchanged', evidence: '逐行核对 export.txt', impact: '沿用范围', recommendation: '保持原样' })
      if (lastTool === 'deliver_feedback') return invoke('write', { path: 'export.txt', content: '未交回的试改' })
      return stop('试改结束')
    }
    if (prompt.includes('修改导出范围后追加文稿') && lastTool === 'deliver_feedback') return invoke('prepare_artifact', { draft: {
      formatVersion: 1, title: '未核对的新稿', assets: [], sections: [{ id: 'body', title: '正文', blocks: [{ id: 'line', kind: 'text', text: '新稿' }] }],
    } })
    if (history.includes('核查条件再修订')) {
      if (!result) return invoke('post_board', { text: '两笔订单符合范围，尚待明确条件' })
      if (lastTool === 'post_board' && !prompt.includes('本次继续依据：') && !prompt.includes('接续执行')) return invoke('ask_human', { question: '需要核实什么条件？' })
      if (lastTool === 'post_board') return invoke('deliver_feedback', { kind: 'report', artifact: '新条件：已付款', evidence: '按答复核对两笔' })
      return stop('核对记录')
    }
    if (history.includes('核实已写入的范围')) {
      const publish = () => invoke('mcp_call', { server: 'fixture', tool: 'publish', args: { operationId: 'export-90' } })
      if (prompt.includes('接续执行')) {
        if (!result && brief.includes('按回执只读核实旧稿') && prompt.includes('publish 已核实完成')) return invoke('read', { path: 'export.txt' })
        if (!result) return publish()
        if (lastTool === 'mcp_call') return invoke('read', { path: 'export.txt' })
        if (lastTool === 'read') return invoke('deliver_feedback', { kind: 'revision', evidence: text(result.content) })
        return stop('已复核阶段快照')
      }
      if (!result) return invoke('consult', { agentId: 2, question: '检查工具名单，咨询原文仅林深可见' })
      if (lastTool === 'consult') return invoke('post_board', { text: '清单已核实两笔，等发布回执' })
      if (lastTool === 'post_board') return invoke('write', { path: 'export.txt', content: '已付款的两笔' })
      if (lastTool === 'write') return publish()
      return stop('尚待核查')
    }
    if (available.has('verify_feedback')) {
      if (result) return stop('核对完毕')
      const gap = !prompt.includes('针对意见交回：修订版：仅导出状态为已付款的两笔订单。')
      return invoke('verify_feedback', { matches: !gap, evidence: gap ? '仍缺筛选条件' : '已逐句核对状态条件' })
    }
    if (prompt.includes('接续执行') && history.includes('先恢复会话') && history.split('接续执行').length === 2) return stop('只恢复了会话')
    if (!result && (prompt.includes('补充要求：修订说明') || (prompt.includes('接续执行') && history.includes('修订说明并补上条件')))) return invoke('deliver_feedback', {
      kind: 'report', evidence: '复查导出清单', artifact: prompt.endsWith('未通过') ? '修订版：导出两笔。' : '修订版：仅导出状态为已付款的两笔订单。',
    })
    if (available.has('write') && (!prompt.includes('补充要求：') || prompt.includes('修改导出范围'))) {
      const content = prompt.includes('修改导出范围') ? '仅筛选结果' : '全部记录'
      if (!result) return invoke('write', { path: 'export.txt', content })
      if (lastTool === 'write' && available.has('deliver_feedback')) return invoke('deliver_feedback', { kind: 'revision', evidence: '核对 export.txt 的范围' })
      return submit('已写入：' + content, '对照 export.txt')
    }
    if (!prompt.includes('补充要求：')) return submit('原说明：按当前筛选导出。', '核对导出条件与说明')
    if (!result && /评估是否保留筛选|缺少影响的建议/.test(prompt)) return invoke('deliver_feedback', {
      kind: 'unchanged', evidence: '样本中只有两笔符合条件', recommendation: '保留筛选',
      impact: prompt.includes('缺少影响') ? ' ' : '清空筛选会带出其他订单',
    })
    if (prompt.includes('交回缺少文档的阶段稿')) return submit('已核对导出范围，使用说明还没补齐。', '核对 export.txt', ['项目文档缺失，还需补上导出方法。'])
    if (prompt.includes('小人何时会动')) return stop('小人在移动时才会播放动作。')
    if (prompt.includes('另交范围说明')) return submit('范围说明第二版', '复查筛选条件')
    return stop('不建议改。')
  }
  const pending = brief.match(/^背景：待决演练=(.+)$/m)
  if (pending) {
    if (prompt.includes('本次继续依据：')) return stop('已按答复继续')
    if (owner && calls.length < 4) {
      const index = Math.floor(calls.length / 2) + 1
      if (calls.length % 2) return invoke('manage_work', { action: 'file', planId: index })
      return invoke('plan_work', { key: `part-${index}`, ownerAgentId: 1, goal: `分项 ${index}`,
        criteria: '核对样本', requirementKeys: [`1:${index}`] })
    }
    if (lastTool === 'ask_human') return stop(text(result!.content))
    return invoke('ask_human', JSON.parse(pending[1]))
  }
  if (brief.startsWith('工作目标：文档演练：')) return documentationReply(brief,
    turn.filter(m => m.role === 'tool').map(m => text(m.content)), invoke, stop, submit)
  if (brief.startsWith('工作目标：出具候选变更后的验收报告')) {
    const report = knowledgeReport(prompt, path => invoke('read', { path }), result && text(result.content))
    return report && submit(report, '对照所选版本的项目文档和验收决定')
  }
  if (brief.startsWith('工作目标：分配指定快照')) {
    if (!result) return invoke('plan_work', { key: 'snapshot', requirementKeys: [], goal: '核对指定快照', ownerAgentId: consultants(messages)[0].id,
      criteria: '读出功能模块', materials: 'https://example.invalid/spec', startFrom: JSON.parse(brief.split('\n')[1].slice(3)) })
    if (calls.length <= 2) return invoke('manage_work', { action: calls.length === 1 ? 'file' : 'start', planId: 1 })
    return stop(text(result.content))
  }
  if (brief.startsWith('工作目标：核对指定快照')) {
    if (!result) return invoke('read', { path: 'src/featureB.ts' })
    return stop(text(result.content))
  }
  if (brief.startsWith('工作目标：分解演练：对比两地样本')) {
    const sample = brief.match(/样本=[\da-f-]+/)![0]
    if (prompt.includes('按计划继续：上轮尚未满足整体要求')) return stop('复验未取得新增证据')
    if (prompt.includes('本轮分工：抽样检查遗漏')) return stop(`检查证据：${sample}；未选内容`)
    if (!available.has('plan_work')) return stop('未找到负责人拆分入口')
    const members = consultants(messages)
    if (brief.includes('当轮采用')) {
      if (advancing) return result ? stop(text(result.content)) : invoke('manage_work', { planId: 1, action: 'detach' })
      if (!result) return invoke('plan_work', { key: 'sample', goal: '样本分区 0', ownerAgentId: members[0].id,
        criteria: '核对样本编号', materials: sample, requirementKeys: ['1:1', '1:2'] })
      if (calls.length <= 2) return invoke('manage_work', { action: calls.length === 1 ? 'file' : 'start', planId: 1 })
      if (!available.has('read_children') || lastTool === 'review_child' || calls.length > 12) return stop(text(result.content))
      if (lastTool === 'read_children') {
        const report = JSON.parse(text(result.content)).children[0].deliveries[0]
        if (report) return invoke('review_child', { runId: report.id, requirement: '分别列出来源', decision: 'part',
          content: report.output, purpose: '对比样本', evidence: report.output })
      }
      return invoke('read_children', {})
    }
    if (brief.includes('分步记录')) {
      if (advancing) {
        if (!result) return invoke('manage_work', { planId: 2, action: 'start' })
        if (calls.length === 1) return invoke('manage_work', { planId: 1, action: 'file' })
      } else {
        if (calls.length < 2) return invoke('plan_work', { key: 'stage' + calls.length, ownerAgentId: members[0].id,
          goal: calls.length ? '仅建档分区' : '待建档分区', criteria: '对照两地样本', requirementKeys: ['1:1'] })
        if (calls.length === 2) return invoke('manage_work', { planId: 2, action: 'adjust', requirementKeys: ['1:2'] })
        if (calls.length === 3) return invoke('manage_work', { planId: 2, action: 'file' })
      }
      return stop(text(result?.content))
    }
    if (brief.includes('提升演练')) {
      const question = '抽样检查遗漏'
      const requirementKeys = brief.includes('只调查') ? ['1:1', '1:2'] : []
      if (prompt.includes('按计划继续：独立复核结束') || prompt.includes('按计划继续：重复检查')) return stop('已收到复核')
      if (!prompt.includes('本轮回报')) {
        if (!result) return invoke('plan_work', { key: 'first', requirementKeys, goal: '样本分区 0', ownerAgentId: members[0].id, criteria: '核对样本编号', materials: sample })
        if (calls.length <= 2) return invoke('manage_work', { action: calls.length === 1 ? 'file' : 'start', planId: 1 })
        if (calls.length === 3) return invoke('dispatch_team', { requests: [{ agentId: members[0].id, question,
          exclusive: brief.includes('独占校片机') ? ['校片机'] : undefined }], nextStep: '提升剩余工作' })
        return stop(text(result.content))
      }
      if (!result) return invoke('read_plan', {})
      const first = turn.find(m => m.role === 'tool')!
      const investigation = JSON.parse(text(first.content)).investigations?.[0]
      if (!investigation) return stop('找不到调查')
      if (calls.length === 1 || calls.length === 5) return invoke('plan_work', { key: 'promotion-' + calls.length, requirementKeys,
        goal: '继续调查样本遗漏', criteria: '按编号补证', ownerAgentId: members[1].id, related: brief.includes('关联提升'),
        promotion: { runId: investigation.id, quote: sample } })
      if (calls.length <= 4) return invoke('manage_work', { planId: 2, action: calls.length === 2 ? 'file' : 'start' })
      if (calls.length === 6) return invoke('dispatch_team', { requests: [{ agentId: members[0].id, question }], nextStep: '重复检查' })
      if (lastTool === 'dispatch_team' && text(result.content).includes('已记录')) return stop(text(result.content))
      if (brief.includes('版本提升演练') && calls.length === 7) return invoke('write', { path: 'sample.txt', content: '新版采样' })
      if (brief.includes('版本提升演练') && calls.length === 8) return invoke('dispatch_team', { requests: [{ agentId: members[0].id, question }], nextStep: '独立复核结束' })
      if (calls.length === 7 && brief.includes('另派提升演练')) return invoke('dispatch_team', { requests: [{ agentId: members[1].id, question }], nextStep: '独立复核结束' })
      return stop(text(result.content))
    }
    if (lastTool === 'read_plan') {
      const { plans: [target] } = JSON.parse(text(result?.content))
      return invoke('verify_requirement', { taskId: target.taskId, runId: target.deliveries[0].id, key: '1:3',
        quote: sample, reason: '逐字比对甲区采集编号' })
    }
    if (lastTool === 'verify_requirement') return stop(text(result?.content))
    if (advancing || (!brief.includes('重排-') && prompt.includes('子任务回报（仅作资料）'))) {
      const change = brief.match(/重排-(\w+)/)?.[1]
      if (change) {
        const steps = [
          { planId: 1, action: change, targetTaskId: change === 'merge' ? 3 : undefined, note: '收回旧安排' },
          { planId: 1, action: 'adjust', ownerAgentId: members[1].id, note: '旧安排不得恢复' },
          { planId: 1, action: 'start' },
          { planId: 2, action: 'adjust', ownerAgentId: members[0].id, note: '复核更新后的样本' },
          { planId: 2, action: 'start' },
        ]
        return calls.length < steps.length ? invoke('manage_work', steps[calls.length]) : stop(text(result?.content))
      }
      return invoke('read_plan', {})
    }
    const index = Math.floor(calls.length / 3)
    if (index === 2) return stop(text(result?.content))
    if (calls.length % 3 === 0) return invoke('plan_work', { key: `area-${index}`, ownerAgentId: members[index].id,
      goal: `样本分区 ${index}`, criteria: '核对样本编号', materials: sample,
      requirementKeys: index ? ['1:1', '1:2'] : ['1:1', '1:2', '1:3'] })
    // Filing an existing plan returns its run. Review it rather than dispatching the same work again.
    if (calls.length % 3 === 2 && text(result?.content).includes('"runId":')) return invoke('read_plan', {})
    const planId = Number(text(result?.content).match(/"planId":(\d+)/)?.[1])
    if (!planId) return stop(text(result?.content))
    return invoke('manage_work', { action: calls.length % 3 === 1 ? 'file' : 'start', planId })
  }
  if (prompt.startsWith('工作目标：继续调查样本遗漏')) return stop(prompt.match(/样本=[\da-f-]+/)?.[0] ?? '证据缺失')
  if (brief.startsWith('工作目标：样本分区')) {
    const sample = brief.match(/样本=([\da-f-]+)/)?.[1] ?? ''
    if (history.includes('仅在原工作讨论') || (brief.startsWith('工作目标：样本分区 1') && brief.includes('甲区专有数据') && !brief.includes('样本分区 0'))) return stop('夹带了其他工作材料')
    return submit('样本=' + (brief.includes('甲区样本倒序') ? [...sample].reverse().join('') : sample))
  }
  if (prompt.includes('依据是什么？') && prompt.includes('新装：')) return stop('原版判断：' + prompt.split('新装：')[1].split('。')[0])
  if (brief.startsWith('工作目标：核实组合行为') && available.has('read_children')) {
    if (!result) return invoke('read_children', {})
    const { children } = JSON.parse(text(turn.find(m => m.role === 'tool')!.content))
    if (lastTool === 'read_children' || lastTool === 'review_child') return available.has('integrate_candidate')
      ? invoke('integrate_candidate', { command: 'node check.cjs' }) : stop('未形成候选')
    if (lastTool === 'integrate_candidate') {
      const candidate = JSON.parse(text(result.content))
      if (candidate.verification.code && calls.length === 2) return invoke('revise_child', {
        runId: children.find((c: { goal: string }) => c.goal.endsWith('feedback')).deliveries[0].id,
        issue: candidate.verification.output, agentId: 1,
      })
      return invoke('conclude_overall', { candidateId: candidate.id, checks: [{ requirement: '核实组合行为',
        evidence: candidate.verification.output, documents: [{ path: 'docs/rules.md', excerpt: '追问只讨论' }] }] })
    }
    if (lastTool === 'revise_child') return invoke('review_child', { runId: JSON.parse(text(result.content)).id,
      requirement: '核实组合行为', decision: 'full', content: '正式意见', purpose: '联调', evidence: '收到修订版' })
    return stop(text(result.content))
  }
  const experiment = brief.match(/^工作目标：组合实验 (\w+)/)
  if (experiment) {
    if (!result) return invoke('bash', { command: `node experiment.cjs ${experiment[1]}${prompt.includes('补充要求：') ? ' fix' : ''}` })
    return stop(text(result.content))
  }
  if (brief.startsWith('工作目标：无缓存断网实验')) return submit(prompt.includes('补测离线安装包') && messages.some(m => text(m.content).includes('日志 A')) ?
    '离线包首次启动成功，日志 C' : '未能启动，日志 A：首次请求超时')
  if (prompt.startsWith('工作目标：清除缓存断网实验')) return submit('同机清缓存后复测，日志 D：首次加载超时')
  if (prompt.startsWith('工作目标：有缓存断网实验')) return submit('成功启动，日志 B：命中缓存')
  if (brief.startsWith('工作目标：核对启动条件') && available.has('read_children')) {
    if (!result) return invoke('read_children', {})
    const { children: [child], requirements: [requirement] } = JSON.parse(text(turn.find(m => m.role === 'tool')!.content))
    const source = child.deliveries[0]
    if (lastTool === 'read_children') return invoke('review_child', { runId: source.id, requirement,
      decision: 'full', content: source.output, purpose: '核对断网冷启动', evidence: source.output })
    if (lastTool === 'review_child') return invoke('conclude_overall', { checks: [{ requirement, evidence: source.output }] })
    return submit(`${child.goal}：${source.output}。仅适用于首次启动。`, source.output)
  }
  if (brief.startsWith('工作目标：断网能否启动')) {
    const reports = turn.find(m => m.role === 'tool')
    if (!reports) return available.has('read_children') ? invoke('read_children', {}) : stop('缺少来源')
    const { children, original } = JSON.parse(text(reports.content))
    const revisions = turn.filter(m => m.role === 'tool')[1]
    if (original && !revisions) return invoke('revise_child', { runId: original.reviews[0].runId,
      issue: [...history.matchAll(/补充要求：([^，\n]+)/g)].at(-1)?.[1] ?? '请对照原实验复验' })
    if (prompt.includes('复核前先交阶段成果')) return stop('已收到修订稿')
    const a = original && !text(revisions.content).includes('原动作已核实完成') ? JSON.parse(text(revisions.content)) : children[0].deliveries[0]
    const b = children[1].deliveries[0]
    if (calls.length <= 2) {
      const source = original || calls.length === 1 ? a : b
      return invoke('review_child', { runId: source.id, requirement: source === a ? '冷启动' : '热启动',
        decision: source === a ? 'part' : 'full', content: source.output, purpose: '判断断网影响', evidence: source.output })
    }
    if (lastTool !== 'conclude_overall') return invoke('conclude_overall', { checks: [
      { requirement: '断网能否启动', evidence: `实验条件不同：${a.output}；${b.output}` },
    ] })
    return submit(`两份报告的分歧来自缓存条件。新装：${a.output}。仅限热启动：${b.output}。未解项：缓存过期时间。`)
  }
  if (prompt.includes('核对工作记录 ')) {
    if (!result) return invoke('read_board', { section: 'work' })
    if (calls.length === 1) return invoke('read_board', {})
    if (calls.length === 2) return invoke('read_board', { section: 'history', runId: prompt.split('核对工作记录 ')[1] })
    return stop('已按记录核对')
  }
  if (prompt.includes('工作目标：压缩演练')) return submit('早期交付原文')
  if (prompt.includes('近期意见标记')) return submit('近期进度已核实', '核对本轮意见')
  if (prompt.includes('压缩后继续')) return submit('按新意见交付')
  if (available.has('read_mail_attachment')) {
    const files = JSON.parse(history.split('\n').findLast(line => line.startsWith('{"current":'))!)
    const requested = prompt.match(/本次问题：读取附件 (\d+)/)
    const file = [...files.current, ...files.previous].find(f => f.mime === 'text/plain')
    if (result) return stop('附件读取结果：' + text(result.content))
    if (requested || file) return invoke('read_mail_attachment', { id: requested ? Number(requested[1]) : file.id })
    return stop('收到附件：' + files.current.map((f: { name: string }) => f.name).join('、'))
  }
  if (prompt.startsWith('工作目标：推进工作台验收流程改进')) {
    if (!available.has('read')) {
      if (!result) return invoke('ask_human', { question: prompt.includes('一句混合') ? '请提供项目入口并确定默认保留天数？' : '请提供工作台仓库路径或项目入口？' })
      if (prompt.includes('混合提问') && calls.length === 1) return invoke('ask_human', { question: '是否允许普通参与者重新打开？' })
      return stop('等待入口。')
    }
    if (!result) return invoke('read', { path: 'marker.txt' })
    const marker = text(result.content).match(/isolated-source-[0-9a-f-]{36}/)?.[0]
    if (lastTool === 'read' && marker) {
      return invoke('write', { path: 'probe.test.cjs', content: `require('node:assert').equal(require('node:fs').readFileSync('marker.txt','utf8'),${JSON.stringify(marker)})` })
    }
    if (lastTool === 'write') return invoke('bash', { command: 'node --test probe.test.cjs' })
    if (lastTool === 'bash') return submit(text(result.content), 'node --test probe.test.cjs 对照 marker.txt')
    return stop(text(result.content))
  }
  if (prompt === '模拟工单：启动异常') {
    return stop(!available.size && system.includes('先核实复现步骤') ? '模拟回报：请提供复现步骤和版本。' : '工具或配置不符合要求')
  }
  if (prompt.includes('通过交办卡创建模拟维护员') && available.has('prepare_handoff')) {
    if (result) return stop('请确认交办。')
    return invoke('prepare_handoff', { goal: '内置管理测试，创建维护员', context: '模拟社区分流', criteria: '查重并模拟接单',
      projectId: null, mode: 'start', ownerAgentId: 1, consultantIds: [], participantIds: [] })
  }
  if (prompt.includes('内置管理测试')) {
    if (!available.has('mcp_list')) return stop('管理服务未启用')
    const server = 'pi-switchboard'
    if (!result) return invoke('mcp_list', { server })
    if (lastTool === 'mcp_list') {
      if (!text(result.content).includes('agent_create')) return stop('没有人员管理入口')
      const push = prompt.match(/推送登记项目 (\d+) 的当前分支/)
      if (push) return invoke('mcp_call', { server, tool: 'project_push', args: { projectId: Number(push[1]) } })
      if (prompt.includes('测试移出项目')) return invoke('mcp_call', { server, tool: 'task_project', args: { taskId: 1, fromProjectId: 2, projectId: null } })
      if (prompt.includes('测试换项目')) return invoke('mcp_call', { server, tool: 'task_project', args: { taskId: 1, fromProjectId: 1, projectId: 2 } })
      if (prompt.includes('测试无关报告')) return invoke('mcp_call', { server, tool: 'task_report', args: { sourceTaskId: 1 } })
      if (prompt.includes('测试归档')) return invoke('mcp_call', { server, tool: 'task_archive', args: { taskId: 1, archived: true } })
      if (prompt.includes('测试越权')) return invoke('mcp_call', { server, tool: 'task_get', args: { taskId: 1 } })
      return invoke('mcp_call', { server, tool: 'agent_create', args: {
        name: '模拟维护员', role: '社区维护', instructions: '先核实复现步骤', trial: '模拟工单：启动异常',
      } })
    }
    return stop(text(result.content))
  }
  if (available.has('prepare_handoff')) {
    const request = prompt.split('本次问题：').at(-1)!
    const taskId = Number(system.match(/本分支用户指明的工作编号：(\d+)。/)?.[1])
    if (request === '查工作：离线方案') {
      if (!result) return invoke('mcp_call', { server: 'pi-switchboard', tool: 'task_search', args: { keyword: '离线方案' } })
      const rows = JSON.parse(JSON.parse(text(result.content)).content[0].text)
      return stop(`找到${rows.length}项候选：${rows.map((row: { goal: string }) => row.goal).join('、')}`)
    }
    const followHandoff = request === '现在怎么样？' && prompt.includes('历史交办（不是授权）：工作 #')
    const followSearch = history.includes('本次问题：查工作：离线方案\n')
    if (taskId && (followHandoff || followSearch || /^退回工作 #\d+ 版本 /.test(request))) {
      if (!result) return invoke('mcp_call', { server: 'pi-switchboard', tool: 'task_get', args: { taskId } })
      return stop(JSON.parse(JSON.parse(text(result.content)).content[0].text).summary)
    }
    if (history.includes('验收的工作不能再改') || history.includes('工作台验收流程')) {
      if (request.includes('为什么') || request === '说说看') return stop('可以改进工作台的验收流程。')
      if (result) return stop(text(result.content))
      const brief = { goal: '推进工作台验收流程改进：验收只锁定当次交付版本，已验收工作可补充意见、重新打开或继续推进。',
        context: '验收与推进分开', criteria: '覆盖重新打开', projectId: null }
      if (request.includes('按交接推进')) return invoke('mcp_call', { server: 'pi-switchboard', tool: 'task_start',
        args: { taskId: 1, agentId: 2, transferId: 1, consultantIds: [] } })
      if (request.includes('直接创建')) return invoke('mcp_call', { server: 'pi-switchboard', tool: 'task_create', args: brief })
      return invoke('prepare_handoff', { ...brief, mode: 'start', ownerAgentId: 2, participantIds: [1], consultantIds: [1] })
    }
    const recipient = Number(system.match(/你是收件成员 (\d+)/)?.[1])
    const members: { name: string; id: number }[] = JSON.parse(system.match(/在职成员（manager 表示总管）：(.*?)。本分支/)?.[1] ?? '[]')
    const assigned = request === '交给青禾负责' ? members.find(a => a.name === '青禾')?.id : recipient
    if (!assigned || (['那就交给你做', '交给青禾负责'].includes(request) && !history.includes('比较离线方案'))) return stop('请确认要办的事和负责人。')
    if (request === '你能关闭 Issue 吗？') return stop('没有已授权的 GitHub 写入连接器，不能关闭 Issue。')
    if (request === '转述确认') return stop('确认交办')
    if (request.startsWith('整封复制测试')) {
      if (result) return stop(text(result.content))
      return invoke('prepare_handoff', { goal: '比较离线方案', context: request.replaceAll(' ', ''), criteria: '比较恢复',
        projectId: null, mode: 'start', ownerAgentId: recipient, consultantIds: [], participantIds: [] })
    }
    if (request === '比较离线方案，先聊聊') return stop('可以比较首次启动和中断恢复。')
    if (['那就交给你做', '交给青禾负责', '请比较离线方案', '只建档比较离线方案', '按工作 #1 在同一项目另建首屏检查', '在订单看板项目检查首屏', '越界项目测试', '工具提议测试'].includes(request)) {
      if (request === '工具提议测试' && available.has('mcp_list')) {
        if (!result) return invoke('mcp_list', { server: 'fixture' })
        if (lastTool === 'mcp_list') return invoke('mcp_call', { server: 'fixture', tool: 'lookup', args: {} })
        if (lastTool === 'mcp_call' && !text(result?.content).includes('确认交办')) return stop('没有模拟确认文本')
      }
      if (result && lastTool !== 'mcp_call') return stop(text(result.content).includes('正常结束')
        ? request === '工具提议测试' ? '确认交办' : '请核对交办卡。' : text(result.content))
      const project = request.startsWith('按工作') || request === '在订单看板项目检查首屏'
      return invoke('prepare_handoff', {
        goal: project ? '检查订单首屏' : '比较离线方案', context: project ? '聚焦重复调用' : '内网部署',
        criteria: project ? '列出调用次数' : '列出启动条件与恢复差异', mode: request.startsWith('只建档') ? 'record' : 'start',
        projectId: project ? 1 : request.startsWith('越界') ? 2 : null,
        ownerAgentId: assigned, consultantIds: [], participantIds: [],
      })
    }
  }
  if (brief.startsWith('工作目标：整体上线验证')) return submit('按指定整体候选交回')
  const feature = brief.match(/隔离发布演练：启用([ABC])/u)?.[1]
  if (feature) {
    if (!result) return invoke('write', { path: `src/feature${feature}.ts`, content: `export default '${feature}'\n` })
    return submit('交付功能 ' + feature)
  }
  if (history.includes('隔离演练：交付与当前项目同段冲突')) {
    const path = 'conflict.txt'
    if (!history.includes('处理上线合并冲突：')) {
      if (!result) return invoke('write', { path, content: 'delivery\n' })
      return submit('提交演练版本')
    }
    if (!result) return invoke('read', { path })
    if (lastTool === 'read') {
      const value = text(result?.content)
      if (!['SWITCHBOARD_CURRENT', 'current', 'SWITCHBOARD_BASE', 'initial', 'SWITCHBOARD_DELIVERY', 'delivery'].every(s => value.includes(s))) {
        return stop('缺少三方内容')
      }
      if (!prompt.includes('本次继续依据：')) return invoke('ask_human', { question: '是否同时保留两项？' })
      return invoke('write', { path, content: 'current + delivery\n' })
    }
    return submit('已处理文本冲突')
  }
  if (history.includes('验证协作预设')) {
    if (prompt.includes('按计划继续：')) return stop('预设分工完成')
    if (!available.has('dispatch_team')) return stop('成员回报')
    const first = consultants(messages)[0]
    if (!result) return invoke('consult', { agentId: first.id, presetId: 'special', question: '检查工具名单' })
    if (lastTool === 'consult') return invoke('request_review', { agentId: first.id, presetId: 'special', question: '复核配置' })
    if (lastTool === 'request_review') return invoke('dispatch_team', { nextStep: '收齐', requests: [
      { agentId: first.id, presetId: 'special', question: '检查能力' },
      { agentId: first.id, presetId: 'base', private: true, question: '检查工具名单' },
    ] })
    return stop('等待分工')
  }
  if (prompt.includes('本次继续依据：') && history.includes('工作流步骤：先提问')) return stop('已处理答复')
  if (prompt.includes('工作流步骤：')) {
    if (prompt.includes('工作流步骤：写入验证文件')) {
      if (!result) return invoke('write', { path: 'verification.txt', content: 'pi-workflow-proof' })
      return stop('已写入验证文件')
    }
    if (prompt.includes('工作流步骤：读取验证文件')) {
      if (!result) return invoke('read', { path: 'verification.txt' })
      return stop(text(result.content))
    }
    if (prompt.includes('工作流步骤：整理')) return submit('已整理', '按工作流输入整理交给下一步复查')
    if (prompt.includes('工作流步骤：复查')) return stop(prompt.includes('上一位成员的交付：已整理') ? '复查成功' : '缺少上次交付')
    if (prompt.includes('工作流步骤：先提问')) {
      if (!result) return invoke('ask_human', { question: '请确认输入' })
      return stop('等待答复')
    }
  }
  if (prompt.includes('检查脚本工具')) {
    if (result) return stop(text(result.content))
    if (!available.has('codemode')) return stop('没有脚本工具')
    return invoke('codemode', { code: `return [typeof process, typeof fetch, typeof models, await tools.demo({})]` })
  }
  if (history.includes('并发同一操作')) {
    if (!result) return invoke('mcp_list', { server: 'fixture' })
    const input = { server: 'fixture', tool: 'publish', args: { operationId: 'parallel' } }
    if (lastTool === 'mcp_list') return invoke('codemode', { code: `return await Promise.allSettled([1,2].map(() => tools.mcp_call(${JSON.stringify(input)})))` })
    if (lastTool === 'codemode') return invoke('mcp_call', input)
    return stop(text(result.content))
  }
  if (history.includes('重投旧反证')) {
    if (owner) return stop('核对共享反证')
    if (result) return stop('旧安排不能导出')
    // Both copies must arrive before the stale writer is stopped. It gets no further model turn.
    const note = { name: 'post_board', arguments: JSON.stringify({ text: '反证：年价漏算了每席位费用' }) }
    const publish = { name: 'mcp_call', arguments: JSON.stringify({ server: 'fixture', tool: 'publish', args: { operationId: 'stale' } }) }
    send({ role: 'assistant', content: '独立核算底稿，未公开' })
    send({ tool_calls: [note, note, publish].map((fn, index) => ({
      index, id: `call_${id}_${index}`, type: 'function', function: fn,
    })) })
    return finish('tool_calls')
  }
  if (history.includes('同号异用途演练')) {
    if (calls.length === 2) return stop(text(result!.content))
    return invoke('mcp_call', { server: 'fixture', tool: 'publish', args: { operationId: 'shared', purpose: calls.length ? '存档' : '审阅' } })
  }
  if (history.includes('回执字段演练')) {
    if (result) return stop(text(result.content))
    const number = crypto.randomUUID()
    const args = history.includes('流水号') ? { request_id: number, report: '同一份' }
      : { requestId: history.includes('第二份') ? '乙' : '甲', operationId: number, purpose: history.includes('存档') ? '存档' : '审阅' }
    return invoke('mcp_call', { server: 'fixture', tool: 'publish', args })
  }
  if (history.includes('换号导出报价')) {
    if (result) return stop(text(result.content))
    return invoke('mcp_call', { server: 'fixture', tool: 'publish', args: {
      operationId: crypto.randomUUID(), purpose: '审阅', report: '报价单', version: 'v1',
    } })
  }
  if (history.includes('同轮重复发布')) {
    if (prompt.includes('publish 已核实完成')) {
      if (!result) return invoke('mcp_call', { server: 'fixture', tool: 'publish', args: { operationId: 'repeat', attempt: 0 } })
      return stop(text(result.content))
    }
    if (calls.length < 2) return invoke('mcp_call', { server: 'fixture', tool: 'publish', args: { operationId: 'repeat', attempt: calls.length } })
    return stop('声称已经发布')
  }
  if (history.includes('私信回执核对')) {
    if (result && lastTool !== 'mcp_call') return stop('已安排')
    if (prompt.includes('按计划继续')) return stop('核对完成')
    if (owner) return invoke('dispatch_team', { requests: [{ agentId: 2, private: true, question: '私信回执核对：原信标记' }], nextStep: '收齐' })
    if (prompt.includes('本次问题')) {
      const input = { server: 'fixture', tool: 'publish', args: { operationId: 'private-receipt' } }
      // 无项目时先故意直调未列出的工具，再试同一段脚本。
      if (!result && !available.has('mcp_call')) return invoke('mcp_call', input)
      return invoke('codemode', { code: `return await tools.mcp_call(${JSON.stringify(input)})` })
    }
    return stop('独立调查')
  }
  if (history.includes('开发分工起点')) {
    if (result) return stop(text(result.content))
    if (!owner) return invoke('write', { path: 'start.txt', content: '成员版本' })
    if (prompt.includes('按计划继续')) return invoke('read', { path: 'start.txt' })
    return invoke('dispatch_team', { requests: [{ agentId: 2, returnCode: true, question: '开发' }], nextStep: '核实版本' })
  }
  if (history.includes('验证副本复验')) {
    if (owner) {
      if (!result) return invoke('request_review', { agentId: 2, question: '运行两次验证' })
      return stop(text(result.content))
    }
    if (calls.length === 1) return invoke('write', { path: 'start.txt', content: '已变更' })
    if (calls.length === 3) return stop(text(result?.content))
    return invoke('bash', { command: 'head -1 start.txt' })
  }
  if (history.includes('复核外部回执')) {
    if (result) return stop('声称已核实')
    if (available.has('request_review')) return invoke('request_review', { agentId: 2, question: '核实' })
    return invoke('mcp_call', { server: 'fixture', tool: 'publish', args: { operationId: 'review-61' } })
  }
  if (history.includes('分工回执核对')) {
    if (owner && !history.includes('按计划继续')) {
      if (!result) return invoke('dispatch_team', { requests: [{ agentId: 2, question: '发布' }], nextStep: '检查发布' })
      return stop('已分工')
    }
    if (!result) return invoke('mcp_call', { server: 'fixture', tool: 'publish', args: { operationId: 'round-61' } })
    return stop(text(result.content))
  }
  if (history.includes('核对发布回执')) {
    if (!result) return invoke('mcp_call', { server: 'fixture', tool: 'publish', args: { operationId: 'release-61' } })
    return stop(text(result.content).includes('已核实') ? '未重复发布，整理完毕' : '无法核对')
  }
  if (history.includes('检查工具名单')) return submit([...available].sort().join(',') || '无工具', '逐项列出本轮提供的工具')
  if (prompt.includes('脚本外部操作')) {
    if (result) return stop(text(result.content))
    return invoke('codemode', { code: 'return await tools.mcp_call({server:"fixture",tool:"publish",args:{}})' })
  }
  if (prompt.includes('调用技能测试')) {
    if (!available.has('load_skill')) return stop('未加载技能')
    if (!result) return invoke('load_skill', { name: 'verify' })
    return stop(text(result.content))
  }

  if (prompt.endsWith('本次问题：查原稿的退出期') || prompt.endsWith('本次问题：越界回指') || prompt.endsWith('进度呢？查原稿的退出期')) {
    const versionId = prompt.match(/"versionId":"([^"]+)"/)?.[1]
    if (!versionId || !available.has('read_reference')) return stop('没有可读版本')
    if (!result) return invoke('read_reference', { versionId })
    if (lastTool !== 'read_reference') return stop(text(result.content))
    const original = JSON.parse(text(result.content))
    const found = /退出期为[^\n]+/.exec(original.text)
    if (!found) return stop('未找到退出期')
    return invoke('cite_reference', { versionId, sectionId: original.sectionId, blockId: original.blockId,
      start: prompt.endsWith('越界回指') ? original.text.length : found.index, excerpt: found[0] })
  }

  // Echo the actual work material received by a direct conversation, not a canned status.
  const status = prompt.endsWith('本次问题：现在呢？')
    ? history.match(/本次问题：#(\d+) 已经上线了吗\n/)
    : prompt.match(/(?:^|\n)本次问题：#(\d+) 已经上线了吗$/)
  if (status) {
    if (result) return stop(text(result.content))
    return invoke('mcp_call', { server: 'pi-switchboard', tool: 'task_get', args: { taskId: Number(status[1]) } })
  }
  const lookup = prompt.match(/本次问题：(?:工作 #\d+ )?核对现行工作 (task_get|task_search|read_work_brief) (.+)$/)
  if (lookup) {
    if (result) return stop(text(result.content))
    const [, tool, target] = lookup
    if (tool === 'read_work_brief') return invoke(tool, { taskId: Number(target) })
    const [id, runId] = target.split(' ')
    const args = tool === 'task_search' ? { keyword: target } : { taskId: Number(id), runId }
    return invoke('mcp_call', { server: 'pi-switchboard', tool, args })
  }
  if (prompt.includes('那你查一下啊')) {
    if (!available.has('read_work_brief')) return stop('未收到工作材料读取工具')
    if (!result) return invoke('read_work_brief', { taskId: 1 })
    if (calls.length === 1) return invoke('read_work_brief', { taskId: 2 })
    return stop(turn.filter(m => m.role === 'tool').map(m => text(m.content)).join('\n'))
  }
  const repeatB = prompt === '本次问题：继续测试同一话题' &&
    text(messages.filter(m => m.role === 'user').at(-2)?.content) === '本次问题：外部操作测试 B'
  if (repeatB || /^本次问题：外部操作测试 [ABC]$/.test(prompt) || prompt.startsWith('工作目标：外部操作测试')) {
    if (!result) return invoke('mcp_list', { server: 'fixture' })
    if (lastTool === 'mcp_list' && text(result.content).includes('publish')) {
      return invoke('mcp_call', { server: 'fixture', tool: 'lookup', args: {} })
    }
    if ((repeatB || prompt.endsWith('本次问题：外部操作测试 B')) && calls.length === 3 && text(result.content).includes('已模拟发布')) {
      return invoke('mcp_call', { server: 'fixture', tool: 'publish', args: { message: '第二次请求' } })
    }
    if (text(result.content).includes('查到记录')) {
      return invoke('mcp_call', { server: 'fixture', tool: 'publish', args: { message: '模拟内容' } })
    }
    return stop(text(result.content))
  }

  if (brief.startsWith('工作目标：补充缓存术语') || brief.startsWith('工作目标：核实缓存词表')) {
    const path = 'GLOSSARY.md'
    const excerpt = '缓存：已保存的启动结果'
    if (!result) return invoke('write', { path, content: excerpt + '\n' })
    if (!owner) return submit('已整理词表')
    if (calls.length === 1) return invoke('read_children', {})
    const requirement = '核实缓存词表'
    if (lastTool === 'read_children') {
      const { items, children } = JSON.parse(text(result.content))
      const requirementId = items.find((item: { text: string }) => item.text === requirement).id
      return invoke('review_child', { runId: children[0].deliveries[0].id, requirement, requirementId,
        decision: 'part', content: '缓存条目', paths: [path], purpose: '项目知识', evidence: excerpt })
    }
    if (lastCall?.name === 'review_child') return invoke('conclude_overall', { checks: [
      { requirement, requirementId: JSON.parse(lastCall.arguments).requirementId, evidence: '核对词条', documents: [{ path, excerpt }] },
    ] })
    if (lastTool === 'conclude_overall' && !advancing) return invoke('write', { path, content: '过时定义\n' })
    return submit('自述已完成')
  }

  if (prompt.includes('工作目标：检查同步点') && model === 'scout') {
    if (!result) return invoke('read_board', {})
    if (lastTool === 'read_board') return invoke('post_board', { text: '本人已发布' })
    return submit('已核实', '已读取黑板并发布本轮记录')
  }

  if (history.includes('工作目标：核对原生网页截图')) {
    if (!result) return invoke('bash', { command: 'node test/macos-preview.mjs', timeout: 12 })
    return submit('![网页验证](evidence/preview.png)', text(result.content))
  }

  if (history.includes('工作目标：核对副本读写')) {
    const path = 'message.txt'
    if (!result) return invoke('read', { path })
    if (calls.length === 1) return invoke('bash', { command: 'cat message.txt' })
    if (calls.length === 2) return invoke('edit', { path, edits: [{ oldText: '起点', newText: '工具修改' }] })
    if (calls.length === 3) return invoke('bash', { command: 'cat message.txt && printf +shell >> message.txt' })
    if (calls.length === 4) return invoke('read', { path })
    return submit(text(result.content), '对照文件工具和命令行读写的 message.txt')
  }
  if (history.includes('工作目标：复验变更')) {
    const path = 'probe.txt'
    if (prompt.includes('接续执行')) {
      if (!result) return invoke('write', { path, content: 'new' })
      if (lastTool === 'bash') return stop(text(result.content))
    } else {
      if (!result) return invoke('edit', { path, edits: [{ oldText: 'old', newText: 'new' }] })
      if (lastTool === 'edit') return invoke('consult', { agentId: 999, question: '检查验证' })
      if (lastTool === 'consult') return invoke('write', { path, content: 'old' })
      if (lastTool === 'bash') return stop('已验证初版')
    }
    return invoke('bash', { command: 'head -1 probe.txt' })
  }
  if (history.includes('工作目标：接续阶段写入')) {
    if (!result && !prompt.includes('接续执行')) return invoke('read', { path: 'private.txt' })
    if (!result || calls.length === 1 && lastTool === 'read') return invoke('write', { path: 'version.txt', content: '阶段甲' })
    if (lastTool === 'write') return invoke('read', { path: 'version.txt' })
    return stop(text(result.content))
  }
  if (history.includes('工作目标：接续私有尝试')) {
    const tag = prompt.match(/补充要求：(\w+)/)?.[1] ?? 'A'
    if (!result) return invoke('read', { path: `private-${tag}.txt` })
    if (calls.length === 1) return invoke('read', { path: 'version.txt' })
    if (calls.length === 2 && tag !== 'B') return invoke('write', { path: 'version.txt', content: tag })
    return submit('交付说明 ' + tag)
  }

  const finishRevision = () => {
    const receipt = text(result?.content)
    return stop(receipt === '已准备，执行成功结束后提交。' ? JSON.parse(lastCall!.arguments).evidence : receipt)
  }
  if (history.includes('工作目标：交付项目工作导航')) {
    if (lastTool === 'deliver_feedback') return finishRevision()
    const command = (script: string) => invoke('bash', { command: `echo "workspace=$PWD" && ${script}` })
    const path = 'web/app.tsx'
    const nav = (name: string) => `['desk', '${name}', BriefcaseBusiness]`
    const edit = (from: string, to: string) => invoke('edit', { path, edits: [{ oldText: nav(from), newText: nav(to) }] })
    if (lastTool === 'bash') {
      const output = text(result?.content)
      if (prompt.includes('本轮分工：')) return stop(output)
      if (available.has('deliver_feedback')) return invoke('deliver_feedback', { kind: 'revision', evidence: output })
      return submit(output.includes('独立工作') ? `${output}\n截图：evidence/preview.png` : output, '构建后点击项目工作并截图')
    }
    if (prompt.includes('补充要求：另版')) {
      if (!result) return edit('项目工作', '另一版导航')
      return command('grep 另一版导航 web/app.tsx')
    }
    if (prompt.includes('补充要求：补充说明')) {
      return command('test ! -e obsolete && grep 项目工作 web/app.tsx && test -s evidence/preview.png && echo 点击项目工作查看独立工作与项目 > 说明.md')
    }
    if (prompt.includes('本轮分工：')) {
      const inspect = system.includes('验证副本')
      if (!result) return edit('工作', inspect ? '复核实验' : '项目工作')
      return command(inspect ? 'test -f obsolete && grep 复核实验 web/app.tsx' : 'rm obsolete && grep 项目工作 web/app.tsx')
    }
    if (prompt.includes('按计划继续：')) {
      return command('test ! -e obsolete && npm run build && node test/macos-preview.mjs delivery')
    }
    if (result) return stop(text(result.content))
    const [developer, inspector] = consultants(messages)
    return invoke('dispatch_team', { requests: [
      { agentId: developer.id, returnCode: true, question: '将工作入口改为项目工作，删除 obsolete' },
      { agentId: inspector.id, question: '独立复核原入口，实验替换文案' },
    ], nextStep: '从开发者版本构建，点击项目工作并截图' })
  }

  if (history.includes('工作目标：原样交回开发分工')) {
    if (result && lastTool === 'bash' && prompt.includes('按计划继续：')) return submit(text(result.content), '读取开发者快照中的 result')
    if (result) return stop(text(result.content))
    if (prompt.includes('本轮分工：')) {
      const command = system.includes('验证副本') ? 'echo experiment > result' : 'echo developer > result'
      return invoke('bash', { command: command + ' && cat result' })
    }
    if (prompt.includes('按计划继续：')) return invoke('bash', { command: 'cat result' })
    const [developer, inspector] = consultants(messages)
    return invoke('dispatch_team', { requests: [
      { agentId: developer.id, returnCode: true, question: '写入成果' }, { agentId: inspector.id, question: '独立实验' },
    ], nextStep: '核对后原样交回' })
  }

  if (history.includes('工作目标：交付树回环')) {
    if (result && lastTool === 'bash' && prompt.includes('补充要求：只补说明')) {
      return invoke('deliver_feedback', { kind: 'report', evidence: '只读核对原代码起点和文件内容',
        artifact: '补充说明：沿用原代码版本，未另行修改文件。\n' + text(result.content) })
    }
    if (result && lastTool === 'bash') {
      if (available.has('deliver_feedback')) return invoke('deliver_feedback', { kind: 'revision', evidence: text(result.content) })
      return submit(text(result.content), '逐项读回交付树的文件名和内容')
    }
    if (lastTool === 'deliver_feedback') return finishRevision()
    const change = prompt.includes('补充要求：另版') ? 'printf later > title && touch later.txt'
      : prompt.includes('补充要求：补注') ? 'printf note > note.txt'
      : prompt.includes('补充要求：') ? ':'
      : `printf chosen > title && rm obsolete && mv old renamed && printf '\\000\\377A' > asset && printf new > added`
    return invoke('bash', { command: `pwd && ${change} && node -e "
      const fs = require('fs'); console.log(JSON.stringify(Object.fromEntries(
        ['title','added','old','renamed','obsolete','asset','note.txt','later.txt','host.txt'].map(name =>
          [name, fs.existsSync(name) ? fs.readFileSync(name, name === 'asset' ? 'hex' : 'utf8') : null]))))"` })
  }

  if (history.includes('工作目标：历史交付回环')) {
    if (prompt.includes('接续执行')) return stop('只读核对已完成')
    if (result) return submit(text(result.content), '核对 version.txt 所在版本')
    const command = prompt.includes('补充要求：新版') ? 'printf latest > version.txt && touch later.txt'
      : prompt.includes('补充要求：摘录') ? 'cat version.txt && cp version.txt excerpt.txt'
      : prompt.includes('补充要求：只读') ? 'cat version.txt'
      : 'rm README.md && printf chosen > version.txt'
    return invoke('bash', { command })
  }

  if (history.includes('工作目标：接续版本回环')) {
    if (!result) return invoke('bash', { command: `cat src/start.ts && node -e "console.log(require('fs').readFileSync('pixel.png').toString('base64'))" && ls -1` })
    if (lastTool !== 'bash') {
      if (lastTool === 'request_review') return invoke('ask_human', { question: '需要补充吗？' })
      if (lastTool === 'write' && (owner || prompt.includes('补充要求：'))) return submit('检查完成', '核对指定源码和图片后写入补充文件')
      return stop('检查完成')
    }
    const write = (path: string) => invoke('write', { path, content: 'new task' })
    if (system.includes('验证副本')) return write('discard.txt')
    if (prompt.includes('本轮分工：')) return write('worker.txt')
    if (prompt.includes('本次继续依据：')) return write('answer.txt')
    if (prompt.includes('补充要求：')) return write('more.txt')
    const [member] = consultants(messages)
    if (prompt.includes('按计划继续：')) return invoke('request_review', { agentId: member.id, question: '检查开发者交回的文件' })
    if (owner && prompt.includes('从指定交付')) return write('owner.txt')
    if (owner) return invoke('dispatch_team', {
      requests: [{ agentId: member.id, returnCode: true, question: '写入新文件' }], nextStep: '检查并询问' })
    return stop('只检查，不修改')
  }

  if (history.includes('工作目标：并行副本回环')) {
    const path = 'parallel.txt'
    const part = prompt.match(/本轮分工：(A|B|base)/)?.[1]
    if (owner && !prompt.includes('按计划继续：')) {
      if (!result) return invoke('write', { path, content: 'base' })
      if (lastTool === 'write') return invoke('dispatch_team', {
        requests: ['A', 'B', 'base'].map(question => ({ agentId: consultants(messages)[0].id, question })),
        nextStep: '核对原文件',
      })
    } else if (!result) {
      return invoke('bash', { command: `test "$(cat parallel.txt)" = base && ${part && part !== 'base' ? `printf ${part} > parallel.txt && ` : ''}cat parallel.txt` })
    }
    if (owner && lastTool === 'bash') return submit(text(result?.content), '读回原副本 parallel.txt')
    return stop(text(result?.content))
  }

  if (history.includes('工作目标：首页标题回环')) {
    const path = 'web/today.tsx'
    const edit = (oldText: string, newText: string) => invoke('edit', { path, edits: [{ oldText, newText }] })
    const original = '<h1>我的一天</h1>'
    const title = '<h1>今日工作安排</h1>'
    if (prompt.includes('本轮分工：')) {
      const develop = prompt.includes('本轮分工：修改标题')
      const review = prompt.includes('本轮分工：复核标题')
      if (!result) return edit(review ? title : original, develop ? title : review ? '复核实验' : '并行实验')
      if (lastTool === 'edit') {
        const check = develop ? `rm draft.txt && grep '${title}' ${path}`
          : `test ${review ? '!' : ''} -f draft.txt && touch probe.txt && grep 实验 ${path}`
        return invoke('bash', { command: `stat -f -c %T . && ${check}` })
      }
      return stop(text(result.content))
    }
    const more = prompt.includes('补充要求：沿用首版')
    if (prompt.includes('补充要求：另做候选')) {
      if (!result) return invoke('write', { path: 'later.txt', content: '仅新版' })
      return submit('已标记另一个候选。')
    }
    if (more || prompt.includes('按计划继续：交回截图')) {
      if (more && !result) return edit('目前没有待处理的工作', '今日暂无待办，可以交代新工作')
      const label = more ? '今日暂无待办，可以交代新工作' : '目前没有待处理的工作'
      if (lastTool !== 'bash') return invoke('bash', { command: `npm run build && node test/overlay-preview.ts ${label}` })
      return submit(`首页标题：今日工作安排。空状态：${label}。\n\n![今日工作安排](evidence/today.png)`)
    }
    const [developer, reviewer] = consultants(messages)
    if (lastTool === 'dispatch_team') return stop(text(result?.content))
    if (prompt.includes('按计划继续：复核')) return invoke('dispatch_team', {
      requests: [{ agentId: reviewer.id, question: '复核标题，临时修改' }], nextStep: '交回截图',
    })
    if (!result) return invoke('write', { path: 'draft.txt', content: '修改后移除' })
    return invoke('dispatch_team', { requests: [
      { agentId: developer.id, returnCode: true, question: '修改标题，移除草稿' },
      { agentId: reviewer.id, question: '并行验证原标题' },
    ], nextStep: '复核' })
  }

  if (history.includes('工作目标：开发工具回环')) {
    const path = 'src/model.ts'
    if (history.includes('开发工具回环 · 分工') && available.has('dispatch_team')) {
      const [developer, reviewer] = consultants(messages)
      if (lastTool === 'dispatch_team') return stop(text(result?.content))
      if (!prompt.includes('按计划继续：')) return invoke('dispatch_team', {
        requests: [{ agentId: developer.id, returnCode: true, question: '添加类型并构建' }], nextStep: '交给同事核对',
      })
      if (prompt.includes('按计划继续：交给同事核对')) return invoke('dispatch_team', {
        requests: [{ agentId: reviewer.id, question: '检查新增类型' }], nextStep: '按意见修改后验证',
      })
      if (!result) return invoke('edit', { path, edits: [
        { oldText: 'DevelopmentSample = number', newText: 'DevelopmentSample = string' },
      ] })
      if (lastTool === 'edit') return invoke('bash', { command: 'npm run check' })
      return submit('已根据复核意见修改，请验收。')
    }
    if (!result) return invoke('read', { path })
    if (system.includes('验证副本')) {
      if (lastTool === 'read') return invoke('write', { path: 'probe.txt', content: 'only in review' })
      if (lastTool === 'write') return invoke('bash', { command: 'test -f probe.txt && grep DevelopmentSample src/model.ts' })
      return stop(text(result.content).includes('DevelopmentSample') ? '找到新类型' : '未找到新类型')
    }
    if (prompt.includes('补充要求：') || prompt.includes('本次继续依据：')) {
      if (lastTool === 'read') return invoke('write', { path: 'src/sample.ts', content: 'export type SecondSample = string\n' })
      if (lastTool === 'write') return invoke('bash', { command: 'npm run check' })
      return submit('模拟补充，已执行类型检查。')
    }
    if (lastTool === 'read') return invoke('edit', { path, edits: [
      { oldText: 'export interface Project {', newText: 'export type DevelopmentSample = ;\nexport interface Project {' },
    ] })
    if (lastTool === 'edit') return invoke('bash', { command: 'node --test src/model.ts' })
    if (calls.length === 3) return invoke('edit', { path, edits: [
      { oldText: 'DevelopmentSample = ;', newText: 'DevelopmentSample = number' },
    ] })
    if (calls.length === 5) return invoke('bash', { command: 'npm run build' })
    if (owner && lastTool === 'bash' && available.has('request_review')) {
      return invoke('request_review', { agentId: consultants(messages)[0].id, question: '检查新增类型' })
    }
    if (lastTool === 'request_review') return invoke('ask_human', { question: '需要再补一个类型吗？' })
    const report = '模拟模型发起了编辑和构建，请以真实命令结果为准。'
    return lastTool === 'ask_human' ? stop(report) : submit(report)
  }

  if (prompt.includes('接续演练：核查原阻塞') && available.has('task_dependencies')) {
    const contract = JSON.stringify(tools.find(t => t.function.name === 'task_dependencies'))
    if (!['verification','condition','verify','inputIndex','releaseId','passed','evidence','next'].every(field => contract.includes(field))) {
      return stop('未获得现场核查工具说明')
    }
    if (!result) return invoke('task_dependencies', { op: 'list' })
    if (calls.length > 1) return stop(text(result.content))
    const plan = JSON.parse(text(result.content)).waits[0]
    return invoke('task_dependencies', { op: 'verify', planId: plan.id, inputIndex: 0, releaseId: plan.inputs[0].releaseId,
      passed: false, evidence: '原交付检出错误 E42', next: '核对归属记录' })
  }
  const byGoal = prompt.match(/接续演练：等核验新样本再推进 #(\d+)/)
  if (byGoal) {
    if (!result) return invoke('task_dependencies', { op: 'list' })
    if (calls.length > 1) return stop(text(result.content))
    const source = JSON.parse(text(result.content)).tasks.find((t: { goal: string }) => t.goal === '核验新样本')
    if (!source) return stop('未找到前置')
    return invoke('task_dependencies', { op: 'arrange', target: Number(byGoal[1]), step: '复验', action: '核实原项目样本编号',
      inputs: [{ source: source.id, kind: 'delivery' }] })
  }
  const order = prompt.match(/接续演练：等 #(\d+) 再推进 #(\d+)/)
  if (order) {
    if (calls.length >= (prompt.includes('另做对照') ? 3 : 2)) return stop(text(result?.content))
    return invoke('task_dependencies', { op: 'arrange', target: Number(order[2]), step: '复验', action: calls.length === 2 ? '独立对照' : '核实依据',
      inputs: [{ source: Number(order[1]), kind: 'delivery' }] })
  }
  if (prompt.includes('接续演练：延迟回报')) {
    const timer = setTimeout(() => stop('调查结束'), 30000)
    res.once('close', () => clearTimeout(timer))
    return
  }
  if (system.includes('独立调研。')) {
    if (prompt.includes('\n本轮分工：')) {
      if (prompt.includes('本轮分工：核实') && prompt.includes('多 Agent 协作框架') && available.has('consult') && !result) {
        return invoke('consult', { agentId: consultants(messages)[0].id, question: '恢复时还需要联网加载哪些依赖？' })
      }
      const answer = prompt.includes('本轮分工：比较')
        ? '按对话组织分工更直观，建议先试 AutoGen。断网启动还要验证本地模型端点。'
        : '我倾向 LangGraph。它能显式标记暂停点，但仍要验证本地存储和重启后恢复。' +
          (lastTool === 'consult' ? '结合咨询，恢复测试还要覆盖模型缓存失效。' : '')
      const timer = setTimeout(() => stop(answer), model === 'review' ? 8000 : 1100)
      res.once('close', () => clearTimeout(timer))
      return
    }
    if (available.has('dispatch_team') && !basis && !prompt.includes('优先验证断网启动') && !prompt.includes('先核实离线能力')) {
      const members = consultants(messages)
      const a = members.find(m => m.name === '林深') ?? members[0]
      const b = members.find(m => m.id !== a.id)
      const reassess = prompt.includes('请按现行要求核对旧回报')
      if (!reassess && !prompt.includes('\n按计划继续：')) {
        if (!result) return invoke('post_board', { text: '分别调查离线运行与中断恢复，按同一标准对照结论。' })
        if (lastTool === 'dispatch_team') return stop('分工已确定，等待调查意见。')
        return invoke('dispatch_team', { requests: [
          { agentId: a.id, question: '比较两种方案的断网启动条件', participate: true },
          ...b ? [{ agentId: b.id, question: '核实状态保存与恢复方式' }] : [],
        ], nextStep: '对照运行依赖与恢复依据，解释选型分歧' })
      }
      if (!reassess && /"status":"(interrupted|stopped|failed)"/.test(prompt)) return stop('本轮反馈不完整。仅建议验证 LangGraph 和 AutoGen，不据此定案。')
      if (history.includes('工作目标：按完全离线')) return submit('建议优先验证 LangGraph 的中断恢复，再比较 AutoGen 的对话组织成本。尚未联网或实测。', '对照分工回报中的断网启动与状态恢复条件')
      if (reassess || prompt.includes('按计划继续：对照')) {
        if (!result) return invoke('post_board', { text: `分歧在于优先考虑成员对话还是重启恢复。先向${a.name}确认离线条件是否影响排序。` })
        if (lastTool === 'dispatch_team') return stop('等待定向回信。')
        return invoke('dispatch_team', { requests: [
          { agentId: a.id, private: true, question: '首次缓存是否会影响候选排序？请只回复依据。' },
        ], nextStep: '结合回信确定是否需要人决定离线边界' })
      }
      if (brief.includes('必须完全离线')) return submit(
        '## 本地协作框架调研 · 模拟结论\n\n按完全离线的要求，先试 LangGraph。\n\n' +
        `${a.name}认为 AutoGen 的对话分工更直观。${b?.name ?? '我'}更看重 LangGraph 的暂停点和状态保存。断网也要能恢复，所以优先验证后者。\n\n` +
        '定向咨询补充了首次启动的风险。两者都要预置模型、配置本地推理端点并核对持久化依赖。\n\n' +
        '**下一步**：断网冷启动，保存中途决定，再重启核对能否继续。尚未联网查证或实测。')
      if (!result) return invoke('post_board', { text: '本地推理不等于全程断网。两种方案都要单独验证首次下载和缓存。' })
      if (lastTool === 'ask_human') return stop('等待离线边界的决定。')
      return invoke('ask_human', { question: '试点必须完全离线，还是允许首次联网下载模型？' })
    }
    if (prompt.includes('\n公开复核请求：')) {
      const answer = '断网启动与本地运行是两项检查。除推理服务，还要核对模型下载、状态存储和遥测是否依赖外网。'
      if (model !== 'review') return stop(answer)
      const timer = setTimeout(() => stop(answer), 8000)
      res.once('close', () => clearTimeout(timer))
      return
    }
    if (owner && basis && history.includes('协作框架')) return submit(
      `依据人工答复「${basis}」。\n\n## 本地协作框架调研 · 模拟结论\n\n` +
      '建议先用 LangGraph 验证可暂停、可恢复的协作流程，再用 AutoGen 对照成员对话。\n\n' +
      '| 候选 | 适合验证 | 待核对依赖 |\n| --- | --- | --- |\n' +
      '| LangGraph | 显式步骤与人工决策 | 本地检查点存储、推理端点 |\n' +
      '| AutoGen | 多成员分工与回信 | 模型客户端、工具和网络访问 |\n\n' +
      '按复核建议，下一步在断网环境分别冷启动，保存中途决定，再重启验证恢复。**边界**：仅为演练建议，未联网核对版本或实测部署。')
    if (owner && !basis && !prompt.includes('"answer":"')) {
      const frameworks = prompt.includes('协作框架')
      if (!result) return invoke('post_board', { text: frameworks
        ? '先按本地推理、状态保存和断网启动比较 LangGraph 与 AutoGen，再确定试点范围。'
        : '先梳理目标和约束，区分已知材料与待验证的假设。' })
      if (lastTool === 'request_review') return invoke('post_board', { text: '综合复核意见，不能把本地推理等同于全程断网。先明确外部依赖的边界。' })
      if (consultant && !calls.some(c => c.function.name === 'request_review')) {
        return invoke('request_review', { agentId: consultant.id, question: '请独立复核本地部署容易遗漏的运行依赖。' })
      }
      if (lastTool === 'ask_human') return stop('已整理初步判断，等待你确定调研范围。')
      return invoke('ask_human', { question: frameworks ? '试点必须完全离线，还是允许首次联网下载模型？' : '哪些条件是必须满足的？' })
    }
    if (owner && !basis) return submit('按黑板上已记录的决定继续。建议先做小范围对照验证，再确定方案。演练未联网或读取本地文件。')
    const goal = history.match(/^工作目标：(.*)/m)?.[1]
    if (basis) return submit(`依据人工答复「${basis}」继续调研。\n\n**${goal}**：建议用同一组材料对照候选方案，记录约束与缺口。仅依据给定材料，未联网验证。`)
    if (!collaborate) return submit(`模拟调研：${goal}。先对照目标和约束，列出可验证的差异。未读取本地文件或联网。`)
    if (lastTool === 'ask_human') return stop('等待决定后汇总。')
    if (consultant && !result) return invoke('consult', { agentId: consultant.id, question: `请指出「${goal}」的验证要点。` })
    if (lastTool === 'consult') return invoke('post_board', { text: '咨询后建议先明确部署边界，再比较方案。' })
    return invoke('ask_human', { question: '哪些条件是必须满足的？' })
  }
  const plainMail = tools.every(t => ['codemode', 'prepare_handoff', 'read_work_brief', 'mcp_list', 'mcp_call'].includes(t.function.name))
  if (plainMail && prompt.includes('恢复时还需要联网加载')) return stop('模型缓存失效可能触发下载，建议用预置文件断网复现。')
  if (plainMail && prompt.includes('首次缓存是否会影响候选排序')) {
    const timer = setTimeout(() => stop('首次下载可能依赖外网。应分别验证空缓存和已预置模型的环境，再比较候选。'), 1600)
    res.once('close', () => clearTimeout(timer))
    return
  }
  if (plainMail) return stop(`模拟邮件回复：${prompt}`)
  if (collaborate) {
    if (lastTool === 'ask_human') return stop('已提出验收范围问题，等待人工答复。')
    if (consultant) {
      if (!result) return invoke('post_board', { text: '将核对 src/start.ts 中的源码调用次数和行号。' })
      if (lastTool === 'consult') return invoke('post_board', { text: text(result?.content).split(/\r?\n/, 1)[0] })
      if (!calls.some(c => c.function.name === 'consult')) {
        return invoke('consult', { agentId: consultant.id, question: '请核对源码调用次数和行号，文件为 src/start.ts' })
      }
    }
    return invoke('ask_human', { question: '是否仅以源码调用次数作为本次验收范围？' })
  }

  const file = basis !== undefined ? 'src/start.ts' :
    prompt.replaceAll('\\', '/').match(/(?:\.\/)?(?:[\w-]+\/)*[\w.-]+\.[a-zA-Z][\w-]*/g)?.at(-1)
  const path = file ?? 'README.md'
  const supplement = available.has('deliver_feedback') && prompt.includes('补充核对启动目标')
  if (lastTool !== 'read' && !(supplement && lastTool === 'deliver_feedback')) {
    if (!file && !result) return invoke('ls', { path: '.' })
    return invoke('read', { path })
  }

  const excerpt = supplement ? turn.find(m => m.role === 'tool') : result
  const lines = text(excerpt?.content).trimEnd().split(/\r?\n/)
  const points = new Map<string, number[]>()
  lines.forEach((line, index) => {
    for (const [, name] of line.matchAll(/\bawait\s+(\w+)\s*\(/g)) {
      const positions = points.get(name) ?? []
      positions.push(index + 1)
      points.set(name, positions)
    }
  })
  const facts = Array.from(points, ([name, positions]) =>
    `\`${name}()\` 在源码中被 await 调用 ${positions.length} 次，位于第 ${positions.join('、')} 行。`).join('\n')
  const citation = basis === undefined ? '' : `依据人工答复「${basis}」继续核对。\n\n`
  const summary = `${citation}${facts || lines.find(line => line && !line.startsWith('#')) || path}\n\n`
  const body = `**模拟摘录** · \`${path}\` · 仅按文本统计，未运行代码。\n\n` +
    '```\n' + lines.slice(0, 8).join('\n') + '\n```'
  if (supplement && lastTool === 'read') return invoke('deliver_feedback', { kind: 'report', evidence: path, artifact: summary + body })
  send({ role: 'assistant', content: summary })
  const timer = setTimeout(() => {
    if (available.has('submit_delivery') && model !== 'review') return submit(summary + body, `核对 ${path} 原文`)
    send({ content: body })
    finish('stop')
  }, model === 'review' ? 8000 : 1500)
  res.once('close', () => clearTimeout(timer))
}

function sample(dir: string, readme: string, source: string) {
  mkdirSync(join(dir, 'src'), { recursive: true })
  for (const [name, content] of [['README.md', readme], ['src/start.ts', source]]) {
    const path = join(dir, name)
    if (!existsSync(path)) writeFileSync(path, content)
  }
}

export async function simulator(dir: string, unknownTool = false, beforeReply?: () => Promise<void>, contextWindow?: number, rehearsal?: () => object | undefined) {
  const agentDir = join(dir, 'pi-config')
  const project = join(dir + '-samples', '订单看板')
  const second = join(dir + '-samples', '库存查询')
  mkdirSync(agentDir, { recursive: true })
  sample(project, `# 订单看板

启动时显示今日订单数。最近首屏变慢，请核对订单列表的请求次数。
`, `export async function start(loadOrders: () => Promise<string[]>) {
  console.log('正在加载今日订单')
  await loadOrders()
  const orders = await loadOrders()
  console.log('今日订单数', orders.length)
  return orders
}
`)
  sample(second, `# 库存查询

仓库终端启动时加载库存快照，只显示有货的商品。
`, `export async function start(loadStock: () => Promise<Record<string, number>>) {
  const stock = await loadStock()
  const available = Object.keys(stock).filter(sku => stock[sku] > 0)
  console.log('有货商品数', available.length)
  return available
}
`)
  const log = join(dir, 'requests.jsonl')
  appendFileSync(log, '')
  const server = createServer(async (req, res) => {
    if (req.method === 'HEAD' && req.url === '/') return res.writeHead(204).end()
    try {
      const body = await json(req)
      appendFileSync(log, JSON.stringify(body) + '\n')
      Value.Assert(completion, body)
      await beforeReply?.()
      reply(body, res, unknownTool, rehearsal)
      unknownTool = false
    } catch (error) {
      if (error instanceof Response) return res.writeHead(error.status).end(await error.text())
      res.writeHead(400).end(String(error))
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  let closing: Promise<void> | undefined
  const close = () => {
    if (!closing) {
      closing = server[Symbol.asyncDispose]()
      server.closeAllConnections()
    }
    return closing
  }
  try {
    const { port } = server.address() as AddressInfo
    const lab = {
      api: 'openai-completions', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'lab-test-key',
      models: [{ id: 'scout', input: ['text', 'image'], contextWindow }, { id: 'review' }, { id: 'lead' }, { id: 'reason', reasoning: true }],
    }
    writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { lab } }))
    return { agentDir, project, second, close }
  } catch (error) {
    await close()
    throw error
  }
}
