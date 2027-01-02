// Script the model boundary only. The workbench must supply the actual decision,
// read the project, publish evidence and return the modified files itself.
export function documentationReply(brief: string, results: string[], invoke: (name: string, args: object) => void,
  stop: (text: string) => void, submit: (report: string, evidence: string) => void) {
  const file = 'docs/rules.md'
  if (brief.startsWith('工作目标：文档演练：覆盖')) {
    if (!results.length) return invoke('write', { path: file, content: '# 验收\n自动验收' })
    return submit('改过规则。', `核对 ${file} 的覆盖版本`)
  }
  if (brief.startsWith('工作目标：文档演练：整体')) {
    if (!results.length) return invoke('write', { path: file, content: '# 验收\n验收绑定用户选定的交付。' })
    if (results.length === 1) return invoke('conclude_overall', { checks: [{ requirement: '文档演练：整体',
      evidence: '文档存在', documents: [{ path: file, excerpt: '# 验收' }] }] })
    return submit('联调通过。', '对照选定候选和整体检查记录')
  }
  const item = JSON.parse(brief.match(/原文仅作依据）：(.+)/)![1])[0]
  const decision = { boardId: item.decision, decision: item.text, scope: '项目所有验收' }
  if (brief.startsWith('工作目标：文档演练：起草')) {
    if (!results.length) return invoke('write', { path: file, content: '# 验收\n' + item.text })
    if (results.length === 1) return invoke('record_documentation', { ...decision, documents: [{ path: file, excerpt: item.text }] })
    return submit('已交回草稿。', `对照 ${file} 和决定 ${item.decision}`)
  }
  const path = '验收.md'
  if (!results.length) return invoke('read', { path })
  if (brief.startsWith('工作目标：文档演练：同轮补齐')) {
    const steps = [
      ['write', { path, content: item.text }],
      ['record_documentation', { ...decision, documents: [{ path, excerpt: item.text }],
        pending: { gap: '词表待补', nextStep: '整理词条' } }],
      ['write', { path: 'GLOSSARY.md', content: '交付：一次提交供核对的成果。' }],
      ['record_documentation', { ...decision, documents: [{ path: 'GLOSSARY.md', excerpt: '交付：一次提交供核对的成果。' }] }],
    ] as const
    const step = steps[results.length - 1]
    return step ? invoke(step[0], step[1]) : submit('交回规则和词表。', '逐项核对验收规则和词表摘录')
  }
  if (brief.startsWith('工作目标：文档演练：不可读')) {
    if (results.length === 1) return invoke('record_documentation', { ...decision,
      documents: ['docs/rules.md', 'GLOSSARY.md'].map(path => ({ path, excerpt: item.text })) })
    return submit('请核对原文。', '登记规则和词表的待核摘录')
  }
  if (brief.startsWith('工作目标：文档演练：交回前覆盖')) {
    if (results.length === 1) return invoke('write', { path, content: item.text })
    if (brief.includes('摘录不符')) {
      if (results.length === 2) return invoke('record_documentation', { decision: '验收用语一致', scope: '报告',
        documents: [{ path, excerpt: '用户选定' }] })
      return submit('补回原决定。', '对照原决定补回验收规则')
    }
    if (results.length === 2) return invoke('record_documentation', { ...decision, documents: [{ path, excerpt: item.text }] })
    if (results.length === 3) return invoke('write', { path, content: '自动验收' })
    return submit('文件已写入。', '按登记摘录复核交回版本')
  }
  if (brief.startsWith('工作目标：文档演练：分工')) {
    const failed = brief.includes('"status":"failed"')
    const pending = failed ? { gap: `委派失败：${results[0]}按旧规则会误换验收对象。`, nextStep: '负责人核对替代范围。' }
      : { gap: '委派整理冲突，未完成。', nextStep: '负责人核对交回的修订。' }
    if (results.length === 1) return invoke('record_documentation', { ...decision, pending })
    if (!failed && results.length === 2) return invoke('dispatch_team', { nextStep: pending.nextStep,
      requests: [{ agentId: 2, returnCode: true, question: '整理验收规则冲突' }] })
    return stop('暂不改写。')
  }
  if (brief.startsWith('工作目标：文档演练：缺口')) {
    if (results.length === 1) return invoke('read', { path: '依据.md' })
    if (results.length === 2 && !brief.includes('待落实')) return invoke('record_documentation', { ...decision,
      documents: [path, '依据.md'].map(path => ({ path, excerpt: item.text })) })
    return submit('尚待核实。', '对照验收.md 和依据.md 的读取记录')
  }
  if (brief.startsWith('工作目标：文档演练：沿用')) {
    if (results.length === 1) return invoke('record_documentation', { ...decision,
      documents: [{ path, excerpt: results[0].split('\n').slice(1).join('\n') || results[0] }] })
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
  return submit('按现行要求核对完毕。', `核对决定 ${item.decision} 对应的项目文档`)
}
