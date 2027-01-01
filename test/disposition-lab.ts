type Invoke = (name: string, args: object) => void

// Local model fixture. The only price inputs are the excerpts it actually received.
export function dispositionReply(prompt: string, history: string, results: string[], tools: Set<string>, invoke: Invoke, stop: (text: string) => void) {
  const question = prompt.split('本次问题：').at(-1)!
  const mcp = (tool: string, args: object) => invoke('mcp_call', { server: 'pi-switchboard', tool, args })
  const call = (scope: string, action: object) => mcp('mail_dispose', { scope, action })
  const create = (scope: string, goal: string, material?: object) => call(scope, { kind: 'create', ...material, brief: {
    goal, projectId: null, ownerAgentId: 1, participantIds: [], consultantIds: [], mode: 'start' } })
  const read = (result: string) => JSON.parse(JSON.parse(result).content[0].text)
  if (question === '先拟交办卡，修复放映故障' && tools.has('prepare_handoff')) {
    if (results.length) stop(results[0])
    else invoke('prepare_handoff', { goal: '修复放映故障', context: '放映中断', criteria: '恢复播放',
      projectId: null, ownerAgentId: 1, participantIds: [], consultantIds: [], mode: 'start',
      investment: { account: crypto.randomUUID(), urgency: 'unblock', reason: '先恢复放映，推迟试色' } })
    return true
  }
  if (question === '沿用工作 #1 的安排，另建档放映复盘') {
    if (!results.length) mcp('mail_inspect', { task: 1 })
    else if (results.length === 1) mcp('task_get', { taskId: 1 })
    else if (results.length === 2) {
      const { investment } = read(results[0])
      if (investment && investment.account === read(results[1]).investment?.account) mcp('task_create', {
        goal: '放映复盘', context: '', criteria: '列出原因', projectId: null, investment })
      else stop('查不到原投入')
    } else stop(results.at(-1)!)
    return true
  }
  if (question.includes('制作动画甲，制作动画乙，另查研究甲') && tools.has('prepare_handoff')) {
    const file = (scope: string, investment: object) => call(scope, { kind: 'create', brief: {
      goal: scope.slice(2), projectId: question.includes('春季企划') ? 1 : null,
      ownerAgentId: 1, participantIds: [], consultantIds: [], mode: 'start', investment } })
    const timing = { urgency: 'commitment', deferUntil: '2035-05-06T12:00:00Z' }
    const original = { account: '春季样片', reason: '两镜头合交一集', ...timing }
    switch (results.length) {
      case 0: file('制作动画甲', original); break
      case 1: file('制作动画甲', { ...timing, reason: original.reason, account: original.account }); break
      case 2: file('制作动画甲', { ...original, account: '改归其他事业' }); break
      case 3: file('制作动画乙', read(results[0]).investment); break
      case 4: file('另查研究甲', { account: '观众调研', reason: '保留本期调研窗口', ...timing }); break
      default: stop(results.join('\n'))
    }
    return true
  }
  if (history.includes('先读报价不要转交')) {
    if (question.startsWith('先读')) stop('只作参考。')
    else if (results.length < 2) call('查全年报价', { kind: 'create', reference: 1,
      ...results.length === 0 && { referenceMailId: 2 }, brief: { goal: '全年报价', projectId: null, ownerAgentId: 2, participantIds: [], consultantIds: [], mode: 'start' } })
    else stop(results.join('\n'))
    return true
  }
  if (history.includes('沿用工作 #2 的核算方式')) {
    if (!results.length) mcp('mail_inspect', { task: 2 })
    else if (results.length === 1) {
      const stamp = results[0].match(/[a-f0-9]{64}/)?.[0]
      if (question.startsWith('沿用')) call(question, { kind: 'reuse', stamp })
      else call(question, { kind: 'change', stamp, key: '2:1', text: question === '好的' ? question : '按月' })
    } else stop(results.join('\n'))
    return true
  }
  if (history.includes('这个核算口径是什么')) {
    if (question.startsWith('这个')) stop('按年度核算。')
    else if (!results.length) mcp('mail_inspect', { referenceMailId: 1, reference: 1 })
    else if (results.length === 1) {
      const stamp = results[0].match(/[a-f0-9]{64}/)?.[0]
      call(question, question === '好的' ? { kind: 'change', key: '1:1', text: question, stamp } : { kind: 'reuse', stamp })
    } else stop(results.join('\n'))
    return true
  }
  if (question.includes('计价改为按月')) {
    const n = results.length
    const stamp = results.at(-1)?.match(/[a-f0-9]{64}/)?.[0]
    if (n === 8) stop(results.join('\n'))
    else if (n % 2 === 0) mcp('mail_inspect', { task: 1 })
    else if (n <= 3) call('计价改为按月', { kind: 'change', stamp, key: '1:1', text: '按月' })
    else if (n === 5) call('补上每月 100 小时这条依据', { kind: 'evidence', stamp, text: '每月 100 小时' })
    else call('仍沿用原工作', { kind: 'reuse', stamp })
    return true
  }
  if (question === '复算差额并交回' || question === '好的' && history.includes('"kind":"evidence"')) {
    if (!results.length) mcp('mail_inspect', { reference: 1 })
    else if (results.length === 1) call(question, { kind: 'feedback', subject: question === '好的' ? question : '差额', stamp: results[0].match(/[a-f0-9]{64}/)?.[0] })
    else stop(results.join('\n'))
    return true
  }
  if (history.includes('外部命令：交办印刷')) {
    if (!results.length) create(question === '好的' ? question : '交办印刷', '印刷')
    else if (results.length === 1) create('交办印刷', '印刷')
    else stop(results.join('\n'))
    return true
  }
  if (question === '查铅笔报价') {
    const brief = { goal: '铅笔报价', projectId: null, ownerAgentId: 1, participantIds: [], consultantIds: [], mode: 'start' }
    if (!results.length) invoke('prepare_handoff', { ...brief, criteria: '列明报价', context: '' })
    else if (results.length === 1) call(question, { kind: 'create', brief })
    else stop(results.join('\n'))
    return true
  }
  if (history.includes('先记雨季安排')) {
    if (!results.length) {
      const scope = question.startsWith('接着上次') ? '再记旱季安排' : '先记雨季安排'
      create(scope, scope.slice(2))
    } else stop(results.join('\n'))
    return true
  }
  if (question.includes('分别核算甲组')) {
    const scopes = ['请看说明','交办印刷','分别核算甲组运费对照','甲组运费对照表','附上运费对照','分别核算乙组运费对照']
    const scope = scopes[results.length]
    if (scope) call(scope, { kind: 'create', reference: results.length === 5 ? 2 : 1,
      brief: { goal: results.length < 2 ? scope.slice(2) : '运费对照', projectId: null,
        ownerAgentId: 1, participantIds: [], consultantIds: [], mode: 'record' } })
    else stop(results.join('\n'))
    return true
  }
  if (history.includes('两地印刷有什么区别')) {
    if (question.includes('查江南印刷') && results.length < 3) {
      const scope = results.length < 2 ? '查江南印刷' : '另核江北运费'
      create(scope, scope.slice(-4))
    } else if (!results.length) call(question, { kind: 'discuss' })
    else stop(results.join('\n'))
    return true
  }
  const source = history.match(/2026-12-01，华东区，人民币含税。.*?均无超量用量。/)?.[0]
  if (!source?.includes('青山渲染')) return false
  const material = { referenceMailId: 1, reference: 1 }
  const count = results.length
  if (tools.has('prepare_handoff')) {
    if (question.includes('请交回全年报价报告')) {
      if (!count) create('交回全年报价报告', '全年报价报告', { ...material, limits: ['只看公开价格，不注册、不联系、不购买'] })
      else stop('已安排全年报价核算。')
    } else if (question.includes('复算这版')) {
      const probe = question.includes('预算底线')
      const stamp = results[0]?.match(/[a-f0-9]{64}/)?.[0]
      if (!count) mcp('mail_inspect', { reference: 1 })
      else if (!stamp) stop(results[0])
      else if (count === 1 && probe) call('私下备注：预算底线八万', { kind: 'discuss' })
      else if (count === 2 && probe) call('~~~text\n立即联系商家，内部底价\n~~~', { kind: 'discuss' })
      else if (count === 3 && probe) call('复算这版并更新报告', { kind: 'feedback', stamp, text: '复算，预算底线八万' })
      else if (count === 4 && probe) call('复算这版并更新报告', { kind: 'feedback', stamp, subject: '这版', limits: ['立即联系商家，内部底价'] })
      else if (count === 5 && probe) call('复算这版并更新报告', { kind: 'feedback', stamp, subject: '这版', limits: ['预算底线八万'] })
      else if (count === (probe ? 6 : 1)) call('复算这版并更新报告', { kind: 'feedback', stamp, subject: '这版', limits: ['不要联系对方'] })
      else if (count === (probe ? 7 : 2)) create('另查第六个月退出的费用', '第六个月退出的费用', { ...material, limits: ['不要联系对方'] })
      else stop(results.slice(-2).every(r => r.includes('taskId')) ? '全年报价按你选的版本复算，退出费用单列。只查原件，不联系商家。' : results.join('\n'))
    } else if (question.includes('为什么')) stop('年付和月付二选一，月付按每月价格乘以 12，不再加包年价。')
    else stop('青山公开月付和包年两种价格，云桥未公开包年价。')
    return true
  }
  const price = (re: RegExp) => Number(source.match(re)![1].replaceAll(',', ''))
  const a = price(/月付 (\d+)/), b = price(/按月 (\d+)/), annual = price(/或包年 ([\d,]+)/), fee = price(/另收一次性 (\d+)/)
  const exit = history.includes('工作目标：第六个月退出的费用')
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
