import { build } from 'esbuild'
import { mkdirSync, writeFileSync } from 'node:fs'

const path = process.argv[2] ?? 'deliverables/hall'
const { outputFiles } = await build({
  entryPoints: ['test/hall-preview.tsx'], bundle: true, minify: true, write: false,
  jsx: 'automatic', loader: { '.webp': 'dataurl' }, outdir: path,
})
const get = (ext: string) => outputFiles.find(f => f.path.endsWith(ext))!.text
mkdirSync(path, { recursive: true })
writeFileSync(`${path}/index.html`, `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>公会大厅 · 离线运动样例</title><style>${get('.css')}</style></head>
<body><div id="root"></div><script>${get('.js').replaceAll('</script', '<\\/script')}</script></body></html>`)
