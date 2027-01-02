import { useEffect, useRef, useState, type ComponentProps } from 'react'
import { ArrowLeft, ArrowRight, ListTree, PanelLeftClose, PanelLeftOpen, X } from 'lucide-react'
import type { Task } from '../src/model.ts'
import { Board } from './board.tsx'
import { WorkQueue } from './WorkQueue.tsx'
import { taskLink } from './work.ts'
import './workspace.css'

type WorkspaceProps = ComponentProps<typeof Board> & {
  loading: boolean
  narrow: boolean
  scoped: boolean
  onNavigate: () => void
  returnToChat?: () => void
  back: string
  next?: { task: Task; phase: string }
}

export function Workspace({ loading, narrow, scoped, back, next, onNavigate, returnToChat, ...board }: WorkspaceProps) {
  const { desk, task, openChat } = board
  const [folded, fold] = useState(false)
  const [mode, select] = useState<'focus' | 'compare'>('focus')
  const [browsing, browse] = useState(false)
  const drawer = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    if (browsing && narrow) drawer.current?.showModal()
    else browse(false)
  }, [browsing, narrow])
  useEffect(() => { drawer.current?.close() }, [task.id])
  const toolbar = useRef<HTMLDivElement>(null)
  const parent = desk.tasks.find(t => t.id === task.parentTaskId && t.projectId === task.projectId)
  const project = desk.projects.find(p => p.id === task.projectId)
  const member = back.startsWith('#agents/') && desk.agents.find(a => a.id === Number(back.split('/')[1]))
  const backLabel = member ? '返回团队 · ' + member.name : back === '#agents/manage' ? '返回成员管理'
    : back.startsWith('#agents') ? '返回团队' : back === '#home' ? '返回首页' : back === '#desk' ? '返回列表' : back === '#archive' ? '返回归档' : back === '#events' ? '返回动态'
    : back.startsWith('#events/') ? project ? '项目动态' : '独立工作动态'
    : back.endsWith('/archive') ? '返回归档' : project ? '项目工作' : '独立工作'
  const queue = <WorkQueue desk={desk} current={task} scoped={scoped} openChat={chat => {
    drawer.current?.close()
    openChat(chat)
  }} onNavigate={() => {
    drawer.current?.close()
    onNavigate()
  }} />
  return <article className="workspace" data-layout={narrow ? mode : 'desk'} data-folded={folded}>
    {narrow ? browsing && <dialog ref={drawer} className="queue-drawer" aria-label="工作队列" onClose={() => browse(false)}>
      <button className="quiet queue-close" aria-label="关闭队列" onClick={() => drawer.current?.close()}><X /></button>
      {queue}
    </dialog> : <div className="queue-column" hidden={folded}>
      <button className="quiet queue-close" aria-label="收起队列" title="收起队列" onClick={() => fold(true)}><PanelLeftClose /></button>
      {queue}
    </div>}
    <div className="task-sheet">
      <div className="line switcher" ref={toolbar}>
        {narrow ? <button className="quiet" aria-label="工作队列" aria-haspopup="dialog" onClick={() => browse(true)}>
          <ListTree />队列
        </button> : folded && <button className="quiet" onClick={() => fold(false)}><PanelLeftOpen />展开队列</button>}
        {(!narrow || !returnToChat) && <a href={back} className={member ? 'team-origin' : undefined}><ArrowLeft /><span>{backLabel}</span></a>}
        {returnToChat ? <button className="quiet chat-return" onClick={returnToChat}><ArrowLeft />回到原话题</button> : parent ? <a className="end back-parent" href={taskLink(parent)}>
          父任务 #{parent.id}<span> · {parent.goal}</span>
        </a> : next && <a className="end next-task" href={taskLink(next.task)} aria-label={'下一件 · ' + next.phase}>
          下一件<span> · {next.phase}</span><span className="cut">{next.task.goal}</span><ArrowRight />
        </a>}
        {narrow && <div role="group" aria-label="阅读方式" className="reading-mode">
          {(['focus', 'compare'] as const).map(value => <button key={value} aria-pressed={mode === value}
            onClick={() => {
              if (mode === value) return
              select(value)
              if (value === 'compare') toolbar.current?.scrollIntoView({ block: 'start' })
            }}>{value === 'focus' ? '聚焦' : '对照'}</button>)}
        </div>}
      </div>
      {/* 仅在换工作时重建黑板。视图切换和旋转屏幕不能重置草稿、执行记录或阅览器。 */}
      {loading ? <p role="status">正在读取工作详情…</p> : <Board key={task.id} {...board} />}
    </div>
  </article>
}
