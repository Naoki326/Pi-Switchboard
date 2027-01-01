type Invoke = (name: string, args: object) => void

// Local model fixture. The only price inputs are the excerpts it actually received.
export function dispositionReply(prompt: string, history: string, results: string[], tools: Set<string>, invoke: Invoke, stop: (text: string) => void) {
  const question = prompt.split('本次问题：').at(-1)!
  const mcp = (tool: string, args: object) => invoke('mcp_call', { server: 'pi-switchboard', tool, args })
  const call = (scope: string, action: object) => mcp('mail_dispose', { scope, action })
  const create = (scope: string, goal: string, context: string, criteria: string) => call(scope, { kind: 'create', brief: {
    goal, criteria, context, projectId: null, ownerAgentId: 1, participantIds: [], consultantIds: [], mode: 'start' } })
  if (question.includes('分别核算甲组')) {
    const scopes = ['请看说明','交办印刷','分别核算甲组','甲组运费','附上甲组资料','分别核算乙组']
    const scope = scopes[results.length]
    if (scope) call(scope, { kind: 'create', reference: results.length === 5 ? 2 : 1,
      brief: { goal: '运费对照', criteria: '列明运费', context: '核对所指报价', projectId: null,
        ownerAgentId: 1, participantIds: [], consultantIds: [], mode: 'record' } })
    else stop(results.join('\n'))
    return true
  }
  if (history.includes('两地印刷有什么区别')) {
    if (question.includes('查江南印刷') && results.length < 3) {
      const scope = results.length < 2 ? '查江南印刷' : '另核江北运费'
      create(scope, scope, '公开价目表', '列出公开价格和来源')
    } else if (!results.length) call(question, { kind: 'discuss' })
    else stop(results.join('\n'))
    return true
  }
  const source = history.match(/2026-12-01，华东区，人民币含税。.*?均无超量用量。/)?.[0]
  if (!source?.includes('青山渲染')) return false
  const criteria = '只用提供的公开资料，不注册、不联系、不购买、不签订、不盯价。缺价注明未知。'
  const count = results.length
  if (tools.has('prepare_handoff')) {
    if (question.includes('请交回全年报价报告')) {
      if (!count) create('交回全年报价报告', '渲染报价 · 全年支出对比', source, criteria)
      else stop('已安排全年报价核算。')
    } else if (question.includes('复算这版')) {
      if (!count) mcp('mail_inspect', { reference: 1 })
      else if (count === 1) {
        const stamp = results[0].match(/[a-f0-9]{64}/)?.[0]
        if (!stamp) stop(results[0])
        else call('复算这版并更新报告', { kind: 'feedback', stamp, text: '复算所选的月付和包年，更新报价。不要联系对方。' })
      } else if (count === 2) create('另查第六个月退出的费用', '渲染报价 · 第六个月退出', source, criteria)
      else stop(results.every(r => r.includes('taskId') || r.includes('stamp')) ? '全年报价按你选的版本复算，退出费用单列。只查原件，不联系商家。' : results.join('\n'))
    } else if (question.includes('为什么')) stop('年付和月付二选一，月付按每月价格乘以 12，不再加包年价。')
    else stop('青山公开月付和包年两种价格，云桥未公开包年价。')
    return true
  }
  const price = (re: RegExp) => Number(source.match(re)![1].replaceAll(',', ''))
  const a = price(/月付 (\d+)/), b = price(/按月 (\d+)/), annual = price(/或包年 ([\d,]+)/), fee = price(/另收一次性 (\d+)/)
  const exit = history.includes('工作目标：渲染报价 · 第六个月退出')
  const update = tools.has('deliver_feedback')
  const evidence = exit ? '青山第 2、5 条与云桥第 1、4 条，按时通知。' : '青山第 2 条，云桥第 1 条。按每月 100 小时核对。'
  const report = (exit ? `第六个月退出\n青山月付 ${a} × 6 = ${a*6} 元，包年不退款，仍为 ${annual} 元。云桥月付 ${b} × 6 = ${b*6}；${b*6} + ${fee} = ${b*6+fee} 元。` :
    `${update ? 'V2 复算' : 'V1 报价'} · 月付与包年二选一\n青山月付 ${a} × 12 = ${a*12} 元，或包年 ${annual} 元。云桥月付 ${b} × 12 = ${b*12} 元，包年未知。${update ? '两种方案不叠加。' : ''}`) + `\n${source.split('。')[0]}。${evidence}未联系商家。`
  if (!count) {
    if (update) invoke('deliver_feedback', { kind: 'report', artifact: report, evidence })
    else invoke('submit_delivery', { report, evidence, gaps: [] })
  } else if (count === 1) invoke('complete_task', { conclusion: evidence })
  else stop(report)
  return true
}
