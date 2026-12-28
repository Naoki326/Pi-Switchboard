import { createContext, useContext, useRef, useState } from 'react'
import { ArrowRight, Quote } from 'lucide-react'
import type { Mail } from '../src/mail.ts'
import type { Desk } from '../src/model.ts'
import { api, Modal } from './forms.tsx'

export const OpenSharedWork = createContext<(id: number, created: boolean) => void>(() => {})

export function Share({
  desk,
  mail,
  refresh,
  close,
}: {
  desk: Desk
  mail: Mail
  refresh: () => Promise<void>
  close: () => void
}) {
  const open = useContext(OpenSharedWork)
  const [target, choose] = useState(mail.taskId ? String(mail.taskId) : desk.tasks.length ? '' : 'new')
  const [text, write] = useState('')
  const [goal, setGoal] = useState('')
  const [busy, wait] = useState(false)
  const [error, fail] = useState('')
  const creating = target === 'new'
  const request = useRef('')
  function change(value: string) {
    write(value)
    request.current = ''
  }
  async function share() {
    wait(true)
    fail('')
    try {
      request.current ||= crypto.randomUUID()
      let id: number
      if (creating) {
        const projectId = desk.practice === 'active' ? desk.projects[0].id : null
        id = (
          await api('/tasks', {
            goal: goal.trim() || text.trim(),
            context: goal.trim() ? text.trim() : '',
            projectId,
          })
        ).id
      } else {
        await api(`/tasks/${target}/board`, { kind: 'note', text: text.trim(), requestId: request.current })
        id = Number(target)
      }
      await refresh()
      close()
      open(id, creating)
    } catch (e) {
      fail(String(e))
      wait(false)
    }
  }
  return (
    <Modal title="带到工作" close={busy ? () => {} : close}>
      <form
        className="share"
        onSubmit={(e) => {
          e.preventDefault()
          void share()
        }}
      >
        <label>
          <span>
            <Quote /> {mail.toName} 的回复 · 选中文字摘录
          </span>
          <textarea
            readOnly
            rows={5}
            aria-label="回信原文"
            value={mail.answer ?? ''}
            onSelect={(e) => {
              const box = e.currentTarget
              if (!busy && box.selectionEnd > box.selectionStart)
                change(box.value.slice(box.selectionStart, box.selectionEnd))
            }}
          />
        </label>
        <label>
          带到哪里
          <select
            aria-label="目标工作"
            disabled={busy}
            value={target}
            required
            onChange={(e) => {
              choose(e.target.value)
              request.current = ''
            }}
          >
            <option value="" disabled>
              请选择新工作或已有黑板
            </option>
            <option value="new">＋ {desk.practice === 'active' ? '新建工作' : '新建独立工作'}</option>
            {desk.tasks.map((task) => (
              <option key={task.id} value={task.id}>
                #{task.id} {task.goal}
                {task.archivedAt ? '（已归档）' : ''}
              </option>
            ))}
          </select>
        </label>
        <label>
          {creating ? '带入新工作的内容' : '要公开的留言'}
          <textarea
            aria-label="要公开的内容"
            rows={3}
            required
            disabled={busy}
            value={text}
            placeholder="从上面选一句，或用自己的话写下结论。"
            onChange={(e) => change(e.target.value)}
          />
        </label>
        {creating && (
          <label>
            工作目标（可选）
            <input
              value={goal}
              disabled={busy}
              onChange={(e) => setGoal(e.target.value)}
              placeholder="不填就用上面的内容作为目标"
            />
          </label>
        )}
        <div className="notice">
          {creating
            ? goal.trim()
              ? '摘录将作为新工作的背景。'
              : '摘录将作为新工作的目标。'
            : '摘录将作为你的留言写入共享黑板。'}
          不会附上原对话，也不会唤醒成员。
        </div>
        {error && <div role="alert">{error}</div>}
        <footer className="line">
          <button type="button" disabled={busy} onClick={close}>
            取消
          </button>
          <button className="primary" disabled={busy || !target || !text.trim()}>
            {creating ? '创建并查看' : '写入黑板'}
            <ArrowRight />
          </button>
        </footer>
      </form>
    </Modal>
  )
}
