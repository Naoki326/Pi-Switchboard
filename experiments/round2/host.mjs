import {d,k,base,shell,hash} from './box.mjs'
import fs from 'node:fs'
import assert from 'node:assert/strict'
fs.writeFileSync(d+'/private-marker','outside')
const paths=fs.readdirSync(k+'/pstack',{recursive:true}).filter(f=>!f.includes('node_modules')&&fs.statSync(k+'/pstack/'+f).isFile()).sort()
console.log('method',hash(JSON.stringify(paths.map(f=>[f,hash(fs.readFileSync(k+'/pstack/'+f))]))))
import {drive} from './drive.mjs'
const bun=await shell('probe',`bun --version; bun ${base}scripts/watch-pr/watch-pr --help | head -1
echo "shell TMPDIR=$TMPDIR"
bun -e 'console.log("env names",Object.keys(process.env).join(","),process.env.PATH)'
printf '#!/bin/sh\\necho gh-stub\\n' > gh; chmod +x gh
PATH="$PWD:$PATH" bun -e 'const cp=require("child_process"); console.log("gh lookup",cp.spawnSync("gh",[],{encoding:"utf8",timeout:1000}).error?.code)'
rm gh
bun test ${base}scripts/watch-pr 2>&1 | grep -E 'EPERM| pass$| fail$'
bun test --preload ${k}/tmp.mjs ${base}scripts/watch-pr 2>&1 | grep -E 'Bun |EPERM| pass$| fail$|error:|\\(fail\\)'
`)
console.log('bun',bun)
assert.match(bun,/Usage: watch-pr/)
import {assemble} from './cut.mjs'
import {story} from './story.mjs'
const pack=assemble()
for(const mode of ['sdk','rpc']){
 const parent=await drive(mode,mode+'-parent','/skill:pstack-poteto-mode 查导出和剪辑，先不上线',[
  ['read',{path:base+'playbooks/bug-fix.md'}],['delegate',{ref:'review'}]],{explicit:true})
 assert(parent.texts[0].startsWith('<skill '))
 assert.equal(parent.tools[1].text,'{"requested":"delegate","ref":"review"}')
 await story(mode,parent,pack)
 for(const fault of ['queue','abort','cut'])await drive(mode,mode+'-'+fault,'独立咨询',[],fault==='queue'?{queue:true}:{fault})
}
