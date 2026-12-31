import { createContext, useContext, useEffect, useRef, useState } from 'react'
import { ArrowRight, ChevronDown, Quote } from 'lucide-react'
import type { Mail } from '../src/mail.ts'
import type { Desk } from '../src/model.ts'
import { api, Modal } from './forms.tsx'
import './cards.css'

export const OpenSharedWork = createContext<(id: number, created: boolean, postId?: number) => void>(() => {})

export function Share({
  desk,
  mail,
  refresh,
  close,
  initialExcerpt = '',
  preferredTaskId,
  onShared,
}: {
  desk: Desk
  mail: Mail
  refresh: () => Promise<void>
  close: () => void
  initialExcerpt?: string
  preferredTaskId?: number
  onShared: (result: { taskId: number; postId: number }) => void
}) {
  const open = useContext(OpenSharedWork)
  const [target, choose] = useState(() => {
    const id = [mail.taskId, mail.context?.taskId, preferredTaskId].find(id => desk.tasks.some(t => t.id === id))
    return id ? String(id) : desk.tasks.length ? '' : 'new'
  })
  const task = desk.tasks.find(t => t.id === Number(target))
  const paragraphs = [...new Set((mail.answer ?? '').split(/\r?\n/).map(line => line.trim()).filter(Boolean))]
  const [narrow, setNarrow] = useState(() => window.matchMedia('(max-width: 480px)').matches)
  useEffect(() => {
    const media = window.matchMedia('(max-width: 480px)')
    const update = () => setNarrow(media.matches)
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])
  const [text, write] = useState(initialExcerpt)
  const lines = text.split('\n')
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
    if (busy || !text.trim() || (!creating && !task)) return
    wait(true)
    fail('')
    try {
      if (task) {
        request.current ||= crypto.randomUUID()
        const { id } = await api(`/tasks/${task.id}/board`, { kind: 'note', text: text.trim(), requestId: request.current })
        await refresh()
        close()
        onShared({ taskId: task.id, postId: id })
      } else {
        const { id } = await api('/tasks', {
          goal: goal.trim() || text.trim(),
          context: goal.trim() ? text.trim() : '',
          projectId: null,
        })
        await refresh()
        close()
        open(id, true)
      }
    } catch (e) {
      fail(String(e))
      wait(false)
    }
  }
  const original = (
    <label>
      <span><Quote /> {mail.toName} 的回复 · 选中文字摘录</span>
      <textarea
        readOnly
        rows={3}
        aria-label="回信原文"
        value={mail.answer ?? ''}
        onSelect={(e) => {
          const box = e.currentTarget
          if (!busy && box.selectionEnd > box.selectionStart)
            change(box.value.slice(box.selectionStart, box.selectionEnd))
        }}
      />
    </label>
  )
  return (
    <Modal title="带到工作" close={busy ? () => {} : close}>
      <form
        className="share"
        onSubmit={(e) => {
          e.preventDefault()
          void share()
        }}
      >
        <strong>摘录可共享结论到工作</strong>
        <small>点选段落或划选原文。请排除私人背景，只公开下方核对过的文字。</small>
        <div className="excerpt-chips" role="group" aria-label="点选段落">
          {paragraphs.map((paragraph, index) => {
            const selected = lines.includes(paragraph)
            return <button key={index} type="button" disabled={busy} aria-pressed={selected}
              onClick={() => change(selected ? lines.filter(line => line !== paragraph).join('\n')
                : text ? `${text}\n${paragraph}` : paragraph)}>
              <span>第 {index + 1} 段 · {paragraph}</span>
            </button>
          })}
        </div>
        {narrow && paragraphs.length > 0 ? (
          <details className="excerpt-original">
            <summary>展开原文自由划选</summary>
            {original}
          </details>
        ) : original}
        <label className="share-target">
          目标工作
          <select
            aria-label="目标工作"
            disabled={busy}
            value={creating || task ? target : ''}
            required
            onChange={(e) => {
              choose(e.target.value)
              request.current = ''
            }}
          >
            <option value="" disabled>
              请选择新工作或已有黑板
            </option>
            <option value="new">＋ 新建独立工作</option>
            {desk.tasks.map((task) => (
              <option key={task.id} value={task.id}>
                #{task.id} {task.goal}
                {task.archivedAt ? '（已归档）' : ''}
              </option>
            ))}
          </select>
          {task && (
            <span className="share-selected" aria-hidden="true">
              <span className="cut">工作 #{task.id} · {task.goal}{task.archivedAt && '（已归档）'}</span>
              <ChevronDown />
            </span>
          )}
        </label>
        <label>
          {creating ? '带入新工作的内容' : '要公开的内容 · 实时预览'}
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
          <button className="primary" disabled={busy || (!creating && !task) || !text.trim()}>
            {creating ? '创建并查看' : '写入黑板'}
            <ArrowRight />
          </button>
        </footer>
      </form>
    </Modal>
  )
}
