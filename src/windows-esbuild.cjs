// esbuild walks to the filesystem root before resolving its entry points.
// Give the WASM CLI a POSIX view rooted at the box, not the Windows drive.
const fs = require('node:fs')
const path = require('node:path')
const root = path.dirname(process.cwd())
const local = file => path.join(root, path.posix.resolve('/work', file))
for (const op of ['open', 'stat', 'lstat', 'readlink', 'readdir', 'mkdir', 'unlink', 'rmdir', 'chmod', 'utimes']) {
  const original = fs[op]
  fs[op] = (file, ...args) => {
    // node_modules is the keeper's read-only junction. Its host target
    // is not a path in the CLI's virtual filesystem.
    if (op === 'lstat' && file === '/work/node_modules') return fs.stat(file, ...args)
    return original(local(file), ...args)
  }
}
process.cwd = () => '/work'
require('./node_modules/esbuild-wasm/bin/esbuild')
