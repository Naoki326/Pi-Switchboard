import { useRef, useState } from 'react'
import { Bot, Database, FileSearch, Send } from 'lucide-react'
import type { Run, Task } from '../src/model.ts'

export const time = (iso: string) => new Date(iso).toLocaleString('zh-CN', { hour12: false })
const states = { running: '执行中', succeeded: '执行成功', failed: '执行失败', stopped: '已停止', interrupted: '已中断' }

export function taskState(task: Task) {
  if (!task.runs.length) return '待委派'
  if (task.runs.some(r => r.status === 'running')) return '调查中'
  return task.runs[0].status === 'succeeded' ? '待验收' : '待跟进'
}

type Props = {
  task: Task
  busy: boolean
  submit: (path: string, body: object, done?: () => void) => Promise<void>
}

export function History({ task, busy, submit }: Props) {
  const [selected, select] = useState('')
  const request = useRef('')
  const { runs } = task
  const run = runs.find(r => r.id === selected) ?? runs[0]
  const active = runs.some(r => r.status === 'running')
  function delegate() {
    request.current ||= crypto.randomUUID()
    void submit('/tasks/' + task.id + '/runs', { requestId: request.current }, () => {
      request.current = ''
      select('')
    })
  }

  return <>
    <div className="action row">
      <Bot />
      <div><strong>{active ? 'Architect 正在调查' : run ? run.status === 'succeeded' ? '检查调查结果与证据' : '核对已有进展，可再次委派' : '委派给 Architect'}</strong>
        <p>只读调查 · 本地模拟提供方，仅比较 CSV 与 JSON 导出样本</p></div>
      {!active && <button className="primary" disabled={busy} onClick={delegate}>
        <Send />{run ? '再次委派' : '委派调查'}
      </button>}
    </div>
    <section>
      <h2>执行记录 <small>{runs.length}</small></h2>
      {!run ? <p>尚未委派。只有点击「委派调查」才会启动 Pi 会话。</p> :
        <div className="history">
          <div className="attempts">{runs.map((item, i) =>
            <button key={item.id} aria-pressed={item === run} onClick={() => select(item.id)}>
              <span>第 {runs.length - i} 次执行</span>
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
