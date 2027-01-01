export function completionReply(brief: string, last: string | undefined, available: Set<string>,
  invoke: (name: string, args: object) => void, stop: (text: string) => void) {
  if (!last) return invoke('submit_delivery', { report: '月付 30，年付 300，节省 30×12−300=60。', evidence: '逐笔核对原报价',
    gaps: brief.includes('缺件') ? ['缺税单'] : [] })
  if (last === 'submit_delivery' && available.has('complete_task')) return invoke('complete_task', { conclusion: '已按原报价复算，差额为 60。' })
  return stop('核对结束')
}
