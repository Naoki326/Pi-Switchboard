const fileNames = { source: '源码', tests: '测试文件', readme: '说明' }
const devices = [['desktop', '桌面'], ['phone', '手机']]
const text = (key, text) => ({ kind: 'text', key, text })
const button = (key, label, selected) => ({ kind: 'button', key, label, selected })
const row = (key, children) => ({ kind: 'row', key, children })
const pageSize = 32000
let screens, files, current, device, line, page, note

function fileIndex(section, targets) {
  const body = section.blocks.find(b => b.id === 'body')?.text ?? ''
  const lines = body.split(/\r\n?|\n/)
  const symbols = []
  const locations = new Map()
  for (const target of targets) {
    if (target.blockId !== 'body' || !target.range?.startLine) continue
    const n = target.range.startLine
    if (n > lines.length) continue
    locations.set(n, target)
    const source = lines[n - 1]
    const name = section.id === 'source'
      ? source.match(/^\s*(?:export\s+)?(?:async\s+)?function\s+([\w$]+)/)?.[1]
        ?? source.match(/^\s*(?:export\s+)?const\s+([\w$]+)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[\w$]+)\s*=>/)?.[1]
      : section.id === 'tests' ? source.match(/^\s*(?:test|it)\s*\(\s*['"`]([^'"`]+)/)?.[1] : undefined
    if (name) symbols.push({ n, name: name.slice(0, 60) })
  }
  return { body, lines, symbols, locations }
}

function open(section, target) {
  current = section
  page = 0
  line = target?.range?.startLine ?? 1
  device = target?.range?.kind === 'asset' ? target.blockId : undefined
}

function pictures() {
  const pair = devices.filter(([id]) => !device || id === device).map(([id, label]) => {
    const assetId = current.images.get(id)?.range.assetId
    const alt = `${current.title} · ${label}`
    if (!assetId) return text(id, `${alt}图未提供`)
    return { kind: 'stack', key: id, children: [text(`${id}-label`, alt),
      { kind: 'image', key: `image-${id}`, assetId, alt }] }
  })
  return [row('devices', [button('pair', '双端对照', !device), ...devices.flatMap(([id, label]) =>
    current.images.has(id) ? [button(`only-${id}`, label, device === id)] : [])]),
    { kind: 'grid', key: 'pictures', children: pair }]
}

function boundary(value, index) {
  const offset = index * pageSize
  return /[\uDC00-\uDFFF]/.test(value.charAt(offset)) ? offset - 1 : offset
}

function documentView() {
  const { body, lines, symbols } = current.file
  const nodes = [text('path', `${current.title} · L${line}`)]
  if (!body) return [...nodes, text('empty', '空文件，没有可定位的行。')]
  if (symbols.length) nodes.push(row('symbols', symbols.map(({ n, name }) =>
    button(`jump-${current.id}-${n}`, `${name} · L${n}`, line === n))))
  if (body.length <= pageSize) {
    nodes.push({ kind: 'code', key: current.id, text: body, line })
  } else {
    const value = lines[line - 1]
    const start = boundary(value, page), end = boundary(value, page + 1)
    const controls = []
    if (line > 1) controls.push(button('prev-line', '上一行'))
    if (page) controls.push(button('prev-page', '上一段'))
    if (end < value.length) controls.push(button('next-page', '下一段'))
    if (line < lines.length) controls.push(button('next-line', '下一行'))
    nodes.push(row('pages', controls), { kind: 'code', key: current.id, text: value.slice(start, end), startLine: line, line })
  }
  return nodes
}

function render(selection) {
  const tab = s => button(`open-${s.id}`, s.file ? fileNames[s.id] : s.title, s === current)
  const children = [row('screens', screens.map(tab)), row('files', files.map(tab)), text('notice', note),
    ...(current.file ? documentView() : pictures())]
  return { tree: { kind: 'stack', key: 'review', children }, ...(selection && { selection }) }
}

export function mount(context) {
  screens = []
  files = []
  note = typeof context.projection === 'string' ? context.projection : '测试未运行。'
  for (const { id, title, blocks } of context.sections) {
    const targets = context.anchors.filter(a => a.sectionId === id)
    const target = targets.find(a => !a.blockId)
    if (Object.hasOwn(fileNames, id)) {
      files.push({ id, title, target, file: fileIndex({ id, blocks }, targets) })
    } else {
      const images = new Map(targets.filter(a => a.range?.kind === 'asset' && context.assetIds.includes(a.range.assetId))
        .map(a => [a.blockId, a]))
      screens.push({ id, title, target, images })
    }
  }
  open(screens[0] ?? files[0])
  return render()
}

export function update(event) {
  if (event.type === 'focus') {
    const section = [...screens, ...files].find(s => s.id === event.target.sectionId)
    if (section) open(section, event.target)
  }
  if (event.type !== 'select') return render()
  const { key, value } = event
  const section = [...screens, ...files].find(s => key === `open-${s.id}`)
  if (section) {
    open(section)
    return render(section.target)
  }
  if (current.file) {
    const { locations, symbols } = current.file
    const jump = symbols.find(s => key === `jump-${current.id}-${s.n}`)
    const number = key === current.id ? value : key === 'next-line' ? line + 1 : key === 'prev-line' ? line - 1 : jump?.n
    const target = locations.get(number)
    if (target) {
      open(current, target)
      return render(target)
    }
    if (key === 'prev-page' && page) page--
    if (key === 'next-page' && (page + 1) * pageSize < current.file.lines[line - 1].length) page++
  } else {
    if (key === 'pair') {
      open(current)
      return render(current.target)
    }
    const target = current.images.get(devices.find(([id]) => key === `only-${id}`)?.[0])
    if (target) {
      open(current, target)
      return render(target)
    }
  }
  return render()
}

export function dispose() {
  screens = files = current = note = device = undefined
}
