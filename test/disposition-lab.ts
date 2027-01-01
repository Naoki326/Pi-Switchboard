export function dispositionReply(prompt: string, history: string, results: string[], invoke: (name: string, args: object) => void, stop: (text: string) => void) {
  const question = prompt.split('本次问题：').at(-1)!
  const call = (scope: string, action: object) => invoke('mcp_call', { server: 'pi-switchboard', tool: 'mail_dispose', args: { scope, action } })
  if (history.includes('两地印刷有什么区别')) {
    if (question.includes('查江南印刷') && results.length < 3) {
      const scope = results.length < 2 ? '查江南印刷' : '另核江北运费'
      return call(scope, { kind: 'create', brief: { goal: scope, criteria: '列出公开价格和来源', context: '公开价目表', projectId: null,
        ownerAgentId: 1, participantIds: [], consultantIds: [], mode: 'start' } })
    }
    if (!results.length) return call(question, { kind: 'discuss' })
    return stop(results.join('\n'))
  }
}
