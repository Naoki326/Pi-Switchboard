import { useRef, useState } from 'react'
import { Bot, Check, CircleCheck, Database, FileSearch, Plus, Send } from 'lucide-react'
import type { Run, Task } from '../src/model.ts'

export const time = (iso: string) => new Date(iso).toLocaleString('zh-CN', { hour12: false })
const states = { running: '执行中', succeeded: '执行成功', failed: '执行失败', stopped: '已停止', interrupted: '已中断' }

export function taskState(task: Task) {
  if (task.acceptedAt) return '已验收'
  if (!task.runs.length) return '待委派'
  if (task.runs.some(r => r.status === 'running')) return '调查中'
  return task.runs[0].status === 'succeeded' ? '待验收' : '待跟进'
}

const nextStep = {
  已验收: '任务已验收', 待委派: '委派给 Architect', 调查中: 'Architect 正在调查',
  待验收: '检查结果，决定是否验收', 待跟进: '核对已有进展，可再次委派',
}

type Props = {
  task: Task
  busy: boolean
  submit: (path: string, body: object, done?: () => void) => Promise<void>
}

export function History({ task, busy, submit }: Props) {
  const [selected, select] = useState('')
  const [editing, edit] = useState(false)
  const [question, setQuestion] = useState('')
  const request = useRef('')
  const { runs } = task
  const run = runs.find(r => r.id === selected) ?? runs[0]
  const state = taskState(task)
  const hasResults = runs.some(r => r.status === 'succeeded')
  function delegate() {
    request.current ||= crypto.randomUUID()
    void submit('/tasks/' + task.id + '/runs', {
      requestId: request.current, question: editing ? question.trim() : null,
    }, () => {
      request.current = ''
      select('')
      edit(false)
      setQuestion('')
    })
  }

  return <>
    {task.acceptedAt ? <div className="action row accepted">
      <CircleCheck /><strong>任务已验收</strong><small>我 · {time(task.acceptedAt)}</small>
    </div> : <div className="action">
      <div className="row">
        <Bot />
        <div><strong>{nextStep[state]}</strong>
          <p>只读调查 · 本地模拟模型，仅比较 CSV 与 JSON 样本</p></div>
        {state !== '调查中' && !editing && <div className="row actions">
          {hasResults ? <>
            <button onClick={() => edit(true)}><Plus />补充调查</button>
            <button className="primary" disabled={busy} onClick={() => submit('/tasks/' + task.id + '/accept', {})}>
              <Check />验收任务
            </button>
          </> : <button className="primary" disabled={busy} onClick={delegate}>
            <Send />{run ? '再次委派' : '委派调查'}
          </button>}
        </div>}
      </div>
      {editing && <form onSubmit={event => { event.preventDefault(); delegate() }}>
        <label>补充要求<textarea autoFocus required value={question} onChange={e => setQuestion(e.target.value)}
          placeholder="例如，补充核对换行、引号和空值" /></label>
        <div className="row"><small>将附上最近一次成功结果。模拟模型固定核对换行、引号与空值。</small>
          <button type="button" onClick={() => edit(false)}>取消</button>
          <button className="primary" disabled={busy || !question.trim()}>提交补充调查</button></div>
      </form>}
    </div>}
    <section>
      <h2>执行记录 <small>{runs.length}</small></h2>
      {!run ? <p>尚未委派。只有点击「委派调查」才会启动 Pi 会话。</p> :
        <div className="history">
          <div className="attempts">{runs.map((item, i) =>
            <button key={item.id} aria-pressed={item === run} onClick={() => select(item.id)}>
              <span>第 {runs.length - i} 次{item.question ? ' · 补充' : '执行'}</span>
              <small className={item.status}>{states[item.status]}</small>
            </button>
          )}</div>
          <Report run={run} key={run.id} busy={busy} stop={() => submit('/runs/' + run.id + '/stop', {})} />
        </div>}
    </section>
  </>
}

function Report({ run, busy, stop }: { run: Run; busy: boolean; stop: () => void }) {
  return <div className="report">
    <div className="row"><Bot size={17} /> 执行者 <strong>{run.executor}</strong>
      <small className={'badge ' + run.status}>{states[run.status]}</small>
      {run.status === 'running' && <button className="danger" disabled={busy} onClick={stop}>中止本次执行</button>}
    </div>
    <div className="dates">开始 {time(run.startedAt)} {run.endedAt && ' · 结束 ' + time(run.endedAt)}</div>
    {run.question && <div className="question">补充要求 · {run.question}</div>}
    {run.status === 'interrupted' && <p>服务退出，执行中断。结束时间为重启时确认中断的时间，未自动重试。</p>}
    <h3><FileSearch />{run.status === 'succeeded' ? '调查结果' : '执行进展'}</h3>
    <div className="output">{run.output || (run.status === 'running' ? '正在准备私有会话…' : '没有返回内容')}</div>
    {run.error && <div role="alert">{run.error}</div>}
    {run.evidence && <details>
      <summary>查看证据 · 本地序列化样本</summary>
      <pre>{run.evidence}</pre>
    </details>}
    <div className="session row"><Database size={15} />
      {run.available ? '私有会话 · 仅 Switchboard 可用' : '会话文件暂不可用'}</div>
    <code>{run.sessionId}</code>
  </div>
}
