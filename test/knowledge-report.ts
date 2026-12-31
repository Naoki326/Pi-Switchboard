// Deterministic loopback only: use the supplied documents, not the checkout or a Task's acceptance state.
export function knowledgeReport(prompt: string, read: (path: string) => void, result?: string) {
  const data = prompt.match(/^本次项目文档：(.+)$/m)?.[1]
  const documents: { path: string; text: string }[] = data ? JSON.parse(data).documents : []
  const guide = documents.find(d => d.path === 'docs/agents/domain.md')
  const link = guide?.text.match(/\[报告规则\]\(\.\.\/([\w-]+\.md)\)/)?.[1]
  if (link) {
    const path = 'docs/' + link
    if (result === undefined) return read(path)
    documents.push({ path, text: result })
  }
  const sources = documents.map(d => d.path).join('、')
  const later = prompt.match(/已知后续修订：([^。]+)/)?.[1]
  if (data && later && !documents.some(d => d.path === later)) return `${later}：本版缺少修订，无法确定验收对象`
  const body = documents.map(d => d.text).join('\n')
  const column = body.match(/^验收报告列名：(.+)$/m)?.[1]
  const rules = [...body.matchAll(/^# 验收绑定(.+)$/gm)].map(match => match[1])
  const selected = prompt.match(/用户选定：([^；]+)/)?.[1]
  const latest = prompt.match(/随后新增：([^。]+)/)?.[1]
  if (!column || !rules.length || !body.includes('验收对象：具体交付')) return '当前版本依据不足'
  if (new Set(rules).size > 1) return `${sources} 冲突：${rules.join('与')}，验收对象可能是${selected}或${latest}，需取舍。`
  const [rule] = rules
  const subject = rule === '用户选定的交付' ? selected : latest
  return `| ${column} |\n| --- |\n| ${subject} |\n依据：${sources}，验收绑定${rule}`
}
