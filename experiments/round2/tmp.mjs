import {tmpdir} from 'node:os'
console.log('Bun before',process.env.TMPDIR,tmpdir())
process.env.TMPDIR=process.cwd()
console.log('Bun after',tmpdir())
