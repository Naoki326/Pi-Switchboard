import { CustomEditor, getSelectListTheme, type ExtensionUIContext, type KeybindingsManager, type TerminalInputHandler, type Theme } from '@earendil-works/pi-coding-agent'
import {
  CombinedAutocompleteProvider, Container, Loader, TuiMainScreen, type AutocompleteProvider, type Component,
  type EditorComponent, type OverlayHandle, type OverlayOptions, type Terminal,
} from '@earendil-works/pi-tui'

export type TerminalScreen = {
  lines: () => string[]
  input: (key: string, columns?: number, rows?: number) => void
  cancel: () => void
}

type Panel = Component & { dispose?(): void }
type EditorFactory = ReturnType<ExtensionUIContext['getEditorComponent']>

// Pi 1.11 exports the manager's type only. Its constructor, unlike create(), doesn't load personal bindings.
const sdk = import.meta.resolve('@earendil-works/pi-coding-agent')
const { KeybindingsManager: Bindings }: { KeybindingsManager: new () => KeybindingsManager } =
  await import(new URL('./core/keybindings.js', sdk).href)

function release(panel: Panel) {
  if (panel.dispose) panel.dispose()
  else if (panel instanceof Loader) panel.stop()
}

export function extensionTerminal(theme: Theme, show: (screen: TerminalScreen) => () => void, status: (name: string, text?: string) => void,
  footerData: { getExtensionStatuses: () => Map<string, string>; getAvailableProviderCount: () => number }) {
  const keys = new Bindings()
  let dispatch: ((data: string) => void) | undefined
  const terminal = {
    columns: 80, rows: 24, kittyProtocolActive: false,
    start(onInput) { dispatch = onInput },
    stop() { dispatch = undefined },
    setTitle(title) { status('title', title) },
    async drainInput() {}, write() {}, moveBy() {}, hideCursor() {}, showCursor() {},
    clearLine() {}, clearFromCursor() {}, clearScreen() {}, setProgress() {}, setProgramStatus() {},
  } satisfies Terminal

  const panels = new Map<string, { component: Panel; container: Container; text: string }>()
  const screens = new Set<TerminalScreen>()
  const listeners = new Set<TerminalInputHandler>()
  const cleanup = new DisposableStack()
  let refresh: NodeJS.Immediate | undefined
  const tui = new class extends TuiMainScreen {
    // Pull frames directly. The main-screen VT diff renderer can write debug and crash files.
    frame() {
      const { columns, rows } = terminal
      const lines = this.resolveFakeCursors(this.render(columns))
      return this.compositeOverlays(lines, columns, rows).map(line => this.prepareTextLine(line))
    }
    override requestRender() {
      if (panels.size && !refresh) refresh = setImmediate(() => this.renderNow())
    }
    protected override doRender() {
      if (refresh) clearImmediate(refresh)
      refresh = undefined
      for (const [name, panel] of panels) {
        try {
          const text = panel.component.render(terminal.columns).join('\n')
          if (text !== panel.text) {
            status(name, text)
            panel.text = text
          }
        } catch (error) {
          status('error:' + name, String(error))
        }
      }
    }
  }(terminal)
  const header = new Container(), above = new Container(), slot = new Container(), below = new Container(), footer = new Container()
  for (const section of [header, above, slot, below, footer]) tui.addChild(section)

  function setPanel(name: string, container: Container, component?: Panel) {
    const previous = panels.get(name)
    if (previous) {
      panels.delete(name)
      previous.container.removeChild(previous.component)
      release(previous.component)
    }
    if (!component) return status(name)
    try {
      const text = component.render(terminal.columns).join('\n')
      status(name, text)
      panels.set(name, { component, container, text })
      container.addChild(component)
    } catch (error) {
      release(component)
      throw error
    }
  }

  const editorTheme = { borderColor: (text: string) => theme.fg('borderMuted', text), selectList: getSelectListTheme() }
  function defaultEditor() {
    const editor = new CustomEditor(tui, editorTheme, keys)
    editor.disableSubmit = true
    return editor
  }
  let editor: EditorComponent & Panel = defaultEditor()
  let factory: EditorFactory
  let initial = ''
  let autocomplete: AutocompleteProvider | undefined
  const readEditor = () => editor.getExpandedText?.() ?? editor.getText()
  const dialogs: Panel[] = []
  function focusSlot() {
    const component = dialogs.at(-1) ?? editor
    slot.clear()
    slot.addChild(component)
    component.invalidate()
    tui.setFocus(component)
  }
  focusSlot()

  const custom: ExtensionUIContext['custom'] = (create, options) => new Promise((resolve, reject) => {
    const pendingKeys: string[] = []
    let component: Panel | undefined
    let overlay: OverlayHandle | undefined
    let updateLayout: (() => void) | undefined
    let end: (() => void) | undefined
    function finish(settle: () => void) {
      if (!screens.delete(screen)) return
      try {
        overlay?.hide()
        if (component && !options?.overlay) {
          const index = dialogs.indexOf(component)
          if (index !== -1) {
            dialogs.splice(index, 1)
            if (index === dialogs.length) focusSlot()
          }
        }
        if (component) release(component)
        settle()
      } catch (error) {
        reject(error)
      } finally {
        if (!screens.size) tui.stop()
        end?.()
      }
    }
    const fail = (error: unknown) => finish(() => reject(error))
    const screen: TerminalScreen = {
      lines() {
        if (!screens.has(screen) || !component) return []
        try {
          updateLayout?.()
          return tui.frame()
        } catch (error) { fail(error); return [] }
      },
      input(key, columns = terminal.columns, rows = terminal.rows) {
        if (!screens.has(screen)) return
        try {
          if (columns !== terminal.columns || rows !== terminal.rows) {
            // Pi pads overlays to the full viewport. Bound allocations to winsize's unsigned short dimensions.
            if (columns > 0xffff || rows > 0xffff) throw Error('终端尺寸超出范围')
            terminal.columns = columns
            terminal.rows = rows
            updateLayout?.()
            tui.invalidate()
            tui.requestRender()
          }
          if (!key) return
          if (component) dispatch?.(key)
          else pendingKeys.push(key)
        } catch (error) { fail(error) }
      },
      // Pi's custom<T> has no cancellation variant. Its non-interactive UI resolves with undefined.
      cancel: () => finish(() => resolve(undefined as never)),
    }
    function mount(panel: Panel) {
      if (!screens.has(screen)) return release(panel)
      component = panel
      if (options?.overlay) {
        const config = options.overlayOptions
        const layout: OverlayOptions = typeof config === 'function' ? {} : config ?? {}
        if (typeof config === 'function') {
          updateLayout = () => {
            for (const key of Object.keys(layout)) Reflect.deleteProperty(layout, key)
            Object.assign(layout, config())
          }
          updateLayout()
        } else if (!config && 'width' in panel && typeof panel.width === 'number') layout.width = panel.width
        overlay = tui.showOverlay(panel, layout)
        options.onHandle?.(overlay)
      } else {
        dialogs.push(panel)
        focusSlot()
      }
      for (const key of pendingKeys) screen.input(key)
      pendingKeys.length = 0
    }
    if (cleanup.disposed) return reject(Error('插件终端已关闭'))
    screens.add(screen)
    try {
      if (screens.size === 1) tui.start()
      const panel = create(tui, theme, keys, result => finish(() => resolve(result)))
      if ('then' in panel) void panel.then(mount).catch(fail)
      else mount(panel)
      if (screens.has(screen)) {
        end = show(screen)
        if (!screens.has(screen)) end()
      }
    } catch (error) { fail(error) }
  })

  const ui: Partial<ExtensionUIContext> = {
    theme, custom,
    onTerminalInput(handler) {
      listeners.add(handler)
      const remove = tui.addInputListener(handler)
      return () => { listeners.delete(handler); remove() }
    },
    setTitle: title => terminal.setTitle(title),
    setWidget(key, content, options) {
      const component = Array.isArray(content) ? { render: () => content, invalidate() {} } : content?.(tui, theme)
      setPanel('widget:' + key, options?.placement === 'belowEditor' ? below : above, component)
    },
    setHeader: create => setPanel('header', header, create?.(tui, theme)),
    setFooter: create => setPanel('footer', footer, create?.(tui, theme, {
      getGitBranch: () => null, onBranchChange: () => () => {},
      ...footerData,
    })),
    getEditorComponent: () => factory,
    setEditorComponent(create) {
      const next = create?.(tui, editorTheme, keys) ?? defaultEditor()
      next.setText(readEditor())
      if (autocomplete) next.setAutocompleteProvider?.(autocomplete)
      if (next !== editor) release(editor)
      editor = next
      factory = create
      if (!dialogs.length) focusSlot()
    },
    addAutocompleteProvider(wrap) {
      autocomplete = wrap(autocomplete ?? {
        async getSuggestions() { return null },
        applyCompletion: CombinedAutocompleteProvider.prototype.applyCompletion,
      })
      editor.setAutocompleteProvider?.(autocomplete)
    },
    getEditorText: readEditor,
    setEditorText(text) { editor.setText(text); tui.requestRender() },
    pasteToEditor(text) { editor.handleInput(`\x1b[200~${text}\x1b[201~`); tui.requestRender() },
  }
  return {
    ui,
    begin(text: string) {
      editor.setText(text)
      initial = readEditor()
    },
    editorText() {
      const text = readEditor()
      return text === initial ? undefined : text
    },
    dispose() {
      if (cleanup.disposed) return
      for (const screen of screens) screen.cancel()
      for (const handler of listeners) tui.removeInputListener(handler)
      listeners.clear()
      tui.stop()
      tui.setFocus(null)
      tui.clear()
      if (refresh) clearImmediate(refresh)
      for (const { component } of panels.values()) cleanup.defer(() => release(component))
      panels.clear()
      cleanup.defer(() => release(editor))
      cleanup.dispose()
    },
  }
}
