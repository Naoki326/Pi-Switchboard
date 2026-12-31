import type { Anchor } from '../../src/artifacts/contract.ts'

export const views = { body: '正文', summary: '摘要', map: '导图', project: '项目视图' }
export type View = keyof typeof views
export type Pane = { slot: 0 | 1; runId: string; view: View; target?: Anchor }
export type ReaderSession = {
  main: Pane
  side?: Pane
  layout: 'main' | 'side' | 'stack'
  selection?: { source: Pane['slot']; sequence: number; anchor: Anchor }
}
export type Action =
  | { type: 'read'; runId: string }
  | { type: 'compare'; runId: string }
  | { type: 'swap' }
  | { type: 'layout'; layout: ReaderSession['layout'] }
  | { type: 'view'; slot: Pane['slot']; view: View }
  | { type: 'fallback'; slot: Pane['slot']; runId: string }
  | { type: 'select'; slot: Pane['slot']; anchor: Anchor; reveal?: boolean }

export function startSession(runId: string): ReaderSession {
  return { main: { slot: 0, runId, view: 'body' }, layout: 'main' }
}

export function primaryAnchor({ main, selection }: ReaderSession) {
  return selection?.anchor.runId === main.runId ? selection.anchor : undefined
}

export function transition(state: ReaderSession, action: Action): ReaderSession {
  const { main, side } = state
  switch (action.type) {
    case 'read':
      if (action.runId === main.runId) return state
      if (action.runId === side?.runId) return transition(state, { type: 'swap' })
      return { ...state, main: { slot: main.slot, runId: action.runId, view: 'body' }, layout: 'main' }
    case 'compare': {
      if (!action.runId) return { ...state, side: undefined, layout: 'main' }
      const linked = action.runId === main.runId
      return { ...state, layout: linked ? 'side' : 'stack', side: {
        runId: action.runId, slot: main.slot === 0 ? 1 : 0,
        view: linked && main.view === 'body' ? 'map' : 'body', target: linked ? main.target : undefined,
      } }
    }
    case 'swap':
      return side ? { ...state, main: side, side: main, layout: state.layout === 'stack' ? 'stack' : 'main' } : state
    case 'layout': return side ? { ...state, layout: action.layout } : state
    case 'fallback': {
      const key = main.slot === action.slot ? 'main' : 'side'
      const pane = state[key]
      return pane?.runId === action.runId && pane.view === 'project'
        ? { ...state, [key]: { ...pane, view: 'body' } } : state
    }
    case 'view': {
      const key = main.slot === action.slot ? 'main' : 'side'
      const pane = state[key]
      if (!pane) return state
      const other = key === 'main' ? side : main
      if (action.view !== 'project' && other?.runId === pane.runId && other.view === action.view && pane.view !== 'project') {
        return { ...state, main: { ...main, view: side!.view }, side: { ...side!, view: main.view } }
      }
      return { ...state, [key]: { ...pane, view: action.view } }
    }
    case 'select': {
      const { anchor, slot } = action
      const source = main.slot === slot ? main : side
      if (source?.runId !== anchor.runId) return state
      const recipient = [main, side].find(p => p?.runId === anchor.runId && p.view === 'body') ?? source
      const focus = (pane: Pane): Pane => pane.runId !== anchor.runId ? pane : {
        ...pane, target: anchor, view: action.reveal && recipient === pane ? 'body' : pane.view,
      }
      return { main: focus(main), side: side && focus(side),
        layout: action.reveal && state.layout !== 'stack' ? recipient === main ? 'main' : 'side' : state.layout,
        selection: { source: slot, sequence: (state.selection?.sequence ?? 0) + 1, anchor } }
    }
  }
}
