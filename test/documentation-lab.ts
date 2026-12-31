// Script the model boundary only. The workbench must supply the actual decision,
// read the project, publish evidence and return the modified files itself.
export function documentationReply(brief: string, results: string[], invoke: (name: string, args: object) => void, stop: (text: string) => void) {
  const item = JSON.parse(brief.match(/原文仅作依据）：(.+)/)![1])[0]
  const decision = { boardId: item.decision, decision: item.text, scope: '项目所有验收' }
  const path = '验收.md'
  if (!results.length) return invoke('read', { path })
  if (brief.startsWith('工作目标：文档演练：分工')) {
    const failed = brief.includes('"status":"failed"')
    const pending = failed ? { gap: `委派失败：${results[0]}按旧规则会误换验收对象。`, nextStep: '负责人核对替代范围。' }
      : { gap: '委派整理冲突，未完成。', nextStep: '负责人核对交回的修订。' }
    if (results.length === 1) return invoke('record_documentation', { ...decision, pending })
    if (!failed && results.length === 2) return invoke('dispatch_team', { developerId: 2, nextStep: pending.nextStep,
      requests: [{ agentId: 2, question: '整理验收规则冲突' }] })
    return stop('暂不改写。')
  }
  if (brief.startsWith('工作目标：文档演练：缺口')) {
    if (results.length === 1) return invoke('read', { path: '依据.md' })
    if (results.length === 2 && !brief.includes('待落实')) return invoke('record_documentation', { ...decision,
      documents: [path, '依据.md'].map(path => ({ path, excerpt: item.text })) })
    return stop('尚待核实。')
  }
  if (brief.startsWith('工作目标：文档演练：沿用')) {
    if (results.length === 1) return invoke('record_documentation', { ...decision,
      documents: [{ path, excerpt: results[0].split('\n').slice(1).join('\n') }] })
  } else {
    if (results.length === 1) return invoke('read', { path: '0001.md' })
    if (results.length === 2) return invoke('read', { path: '0002.md' })
    if (!brief.includes('明确替代 ADR-0001') || !results[1].includes('accepted') || !results[2].includes('proposed')) return stop('缺少替代依据')
    if (results.length === 3) return invoke('consult', { agentId: 2, question: '私信原话：你觉得这轮需要谁帮忙？' })
    const column = item.text.match(/报告显示(.+)。/)[1]
    const documents = [
      { path, excerpt: item.text },
      { path: 'GLOSSARY.md', excerpt: '交付：一次提交供核对的成果。' },
      { path: '规格.md', excerpt: `范围：验收报告。\n验收：报告列出${column}，出现新候选时原选择不变。` },
      { path: '0003.md', excerpt: 'accepted，替代 ADR-0001。\n绑定所选交付，不随最新版本移动，避免误换验收对象。代价是长期保存原选择和证据。' },
    ]
    const next = documents[results.length - 4]
    const unchanged = results[0].split('\n')[1]
    if (next) return invoke('write', { path: next.path, content: next.excerpt + '\n' + (next.path === path ? unchanged + '\n' : '') })
    if (results.length === 4 + documents.length) return invoke('record_documentation', { ...decision,
      documents: [...documents, { path, excerpt: unchanged }] })
  }
  return stop('按现行要求核对完毕。')
}
