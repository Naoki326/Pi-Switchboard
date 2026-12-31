import { request } from 'node:http'
import { createAgentSession, SessionManager } from '@earendil-works/pi-coding-agent'
import { capabilitySummary, networkConfig, sessionPreferences } from './capabilities.ts'
import { performer } from './profiles.ts'
import { sessionRuntime } from './network.ts'
import type { ControlHost } from './management.ts'

// Use the existing command handlers, including revision checks and the writer
// handoff. No configurable base URL, HTTP proxy, cookies or redirects.
export function controlHost(db: ControlHost['db'], dir: string, teams: ControlHost['teams'], transaction: ControlHost['transaction'], tasks: Pick<ControlHost, 'create' | 'repair' | 'workInfo'>, port: () => number): ControlHost {
  return {
    db, teams, transaction, ...tasks, abilities: () => capabilitySummary(dir),
    post(path, payload, signal) {
      return new Promise((resolve, reject) => {
        const req = request({ hostname: '127.0.0.1', port: port(), method: 'POST', path: '/api' + path,
          agent: false, signal, headers: { 'Content-Type': 'application/json' } }, res => {
          let data = ''
          res.setEncoding('utf8').on('data', part => { data += part }).on('error', reject).on('end', () => {
            if (!res.statusCode || res.statusCode >= 300) {
              reject(Error(`工作台未接受请求（${res.statusCode}），请检查目标、版本与当前状态`))
              return
            }
            try { resolve(JSON.parse(data)) } catch { reject(Error('工作台响应异常，请先核实实际结果')) }
          })
        })
        req.on('error', () => reject(Error('工作台请求中断，请先核实实际结果')))
        req.end(JSON.stringify(payload))
      })
    },
    async trial(agent, question, signal) {
      const target = performer(db, agent)
      const runtime = await sessionRuntime(networkConfig(dir))
      try {
        const model = runtime.getModel(target.provider, target.model)
        if (!model) throw Error('目标模型不可用')
        const prefs = sessionPreferences(dir, target.choice?.options, true)
        const prompt = `你是 ${target.name}。职责：${target.role}\n这是一次无工具的模拟接单验证，只用中文回答拟采取的行动及拟稿。不能声称已进行外部操作。`
        const { session } = await createAgentSession({ ...await prefs.options(dir, prompt, []), model, modelRuntime: runtime,
          sessionManager: SessionManager.inMemory(dir) })
        const abort = () => { void session.abort() }
        try {
          signal.throwIfAborted()
          signal.addEventListener('abort', abort, { once: true })
          session.setActiveToolsByName([])
          await session.prompt(question, { expandPromptTemplates: false })
          signal.throwIfAborted()
          const last = session.messages.findLast(m => m.role === 'assistant')
          if (last?.stopReason !== 'stop') throw Error('模拟接单未完成')
          const answer = last.content.map(c => c.type === 'text' ? c.text : '').join('').trim()
          if (!answer) throw Error('没有收到模拟回报')
          return answer
        } finally { signal.removeEventListener('abort', abort); session.dispose() }
      } finally { await runtime.dispose() }
    },
  }
}
