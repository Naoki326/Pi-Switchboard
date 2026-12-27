import { join } from 'node:path'
import { mkdirSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai'
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from '@earendil-works/pi-coding-agent'
import { compareExports } from './investigation.ts'

interface Investigation {
  db: DatabaseSync
  dir: string
  id: string
  prompt: string
  question: string | null
  signal: AbortSignal
}

export async function investigate({ db, dir, id, prompt, question, signal }: Investigation): Promise<'succeeded' | 'stopped'> {
  if (signal.aborted) return 'stopped'
  const agentDir = join(dir, 'agent')
  const cwd = join(dir, 'work')
  mkdirSync(cwd, { recursive: true })
  const modelRuntime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false })
  try {
    const faux = fauxProvider({
      provider: 'switchboard', tokensPerSecond: 8, tokenSize: { min: 1, max: 1 },
    })
    faux.setResponses([context => {
      const last = context.messages.at(-1)
      if (last?.role !== 'user') throw Error('缺少调查要求')
      const input = typeof last.content === 'string' ? last.content :
        last.content.map(c => c.type === 'text' ? c.text : '').join('')
      db.prepare('INSERT INTO calls(runId, input) VALUES (?, ?)').run(id, input)
      const report = compareExports(question !== null)
      db.prepare('UPDATE runs SET evidence = ? WHERE id = ?').run(report.evidence, id)
      return fauxAssistantMessage(report.output)
    }])
    modelRuntime.registerNativeProvider(faux.provider)
    const settingsManager = SettingsManager.inMemory({
      retry: { enabled: false }, compaction: { enabled: false },
    })
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir, settingsManager, noExtensions: true, noContextFiles: true,
      noSkills: true, noPromptTemplates: true, noThemes: true, systemPrompt: '只读调查本地导出样本。',
    })
    await resourceLoader.reload()
    const { session } = await createAgentSession({
      cwd, agentDir, modelRuntime, model: faux.getModel(), settingsManager, resourceLoader,
      sessionManager: SessionManager.create(cwd, join(dir, 'sessions')), noTools: 'all',
    })
    let reason: string | undefined
    let error: string | undefined
    const append = db.prepare('UPDATE runs SET output = output || ? WHERE id = ?')
    const abort = () => { void session.abort() }
    signal.addEventListener('abort', abort)
    const unsubscribe = session.subscribe(event => {
      if (event.type === 'agent_start' && signal.aborted) abort()
      if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
        append.run(event.assistantMessageEvent.delta, id)
      }
      if (event.type === 'message_end' && event.message.role === 'assistant') {
        reason = event.message.stopReason
        error = event.message.errorMessage
      }
    })
    try {
      if (signal.aborted) return 'stopped'
      db.prepare('UPDATE runs SET sessionId = ?, file = ? WHERE id = ?')
        .run(session.sessionId, session.sessionFile!, id)
      await session.prompt(prompt)
      if (reason === 'aborted') return 'stopped'
      if (reason !== 'stop') throw Error(error || '会话未正常结束')
      return 'succeeded'
    } finally {
      signal.removeEventListener('abort', abort)
      unsubscribe()
      session.dispose()
    }
  } finally { modelRuntime.dispose() }
}
