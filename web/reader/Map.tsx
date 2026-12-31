import { useEffect, useState } from 'react'
import type { Target } from '../../src/artifacts/contract.ts'
import { MindMapView } from '../MindMapView.tsx'
import { readingMap, type Topic } from '../mindmap.ts'
import type { Reading } from './useArtifact.ts'

export function ReaderMap({ reading, target, onLocate, close }: {
  reading: Reading; target?: Target; onLocate: (target: Target) => void; close?: () => void
}) {
  const direct = reading.standaloneMap?.()
  const [result, set] = useState<{ reading: Reading; tree: Topic }>()
  const tree = direct ?? (result?.reading === reading ? result.tree : undefined)
  const [failed, fail] = useState(false)
  useEffect(() => {
    if (direct) return
    let active = true
    fail(false)
    readingMap(reading).then(root => { if (active) set({ reading, tree: root }) }, () => { if (active) fail(true) })
    return () => { active = false }
  }, [reading, direct])
  if (failed) return <p role="alert">导图读取失败，请查看正文。{close && <button onClick={close}>关闭</button>}</p>
  if (!tree) return <p role="status">正在读取导图…</p>
  return <MindMapView root={tree} runId={reading.runId} target={target} onLocate={onLocate} close={close}/>
}
