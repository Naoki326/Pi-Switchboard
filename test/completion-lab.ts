export function completionReply(brief: string, last: string | undefined, available: Set<string>,
  invoke: (name: string, args: object) => void, stop: (text: string) => void) {
  if (!last && brief.includes('尝试撤下选样')) return invoke('task_dependencies', { op: 'withdraw', planId: 1 })
  if (brief.includes('制作正片')) {
    if (!last || last === 'task_dependencies') return invoke('submit_delivery', { report: '开场沿用所选样片，字幕与画面同步。', evidence: '对照样片和片头字幕逐帧核对' })
    if (last === 'submit_delivery' && available.has('complete_task')) return invoke('complete_task', { conclusion: '已核对开场画面与字幕。' })
    return stop('核对结束')
  }
  if (!last) return invoke('submit_delivery', { report: '月付 30，年付 300，节省 30×12−300=60。', evidence: '逐笔核对原报价',
    gaps: brief.includes('缺件') ? ['缺税单'] : [] })
  if (last === 'submit_delivery' && available.has('complete_task')) return invoke('complete_task', { conclusion: '已按原报价复算，差额为 60。' })
  return stop('核对结束')
}
