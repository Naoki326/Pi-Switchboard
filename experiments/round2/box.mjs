import fs from 'node:fs'
import {spawn} from 'node:child_process'
import {createHash} from 'node:crypto'
import {once} from 'node:events'
export const {ROOT:d,OUT:out,CHROME}=process.env, k=d+'/kit', base=k+'/pstack/skills/pstack-poteto-mode/'
export const hash=x=>createHash('sha256').update(x).digest('hex')
const profile=fs.readFileSync('src/macos-sandbox.ts','utf8').split('const profile = `')[1].split('`')[0]
  .replaceAll(/\(allow mach-lookup.*|\(deny mach-lookup.*/g,'')+`
(allow file-read-metadata (literal "/") (literal "/private") (literal "/private/tmp") (literal (param "ROOT")))
(allow network-outbound (remote unix-socket (path-literal (param "MODEL"))))
(allow process-exec file-read* file-map-executable (subpath (param "BROWSER")))
(allow sysctl-read (sysctl-name "kern.osproductversion") (sysctl-name "hw.ncpu")
  (sysctl-name "hw.memsize") (sysctl-name "hw.logicalcpu") (sysctl-name "hw.physicalcpu"))
`
export function boxed(name,cmd,args=[],ms=24000){
 const cwd=d+'/'+name
 fs.mkdirSync(cwd,{recursive:true})
 const sock=cwd+'.sock'
 const params={ROOT:d,TOOLS:k,WORK:cwd,PAGE:cwd+'/page.sock',MODEL:sock,BROWSER:CHROME.slice(0,CHROME.lastIndexOf('/'))}
 const p=spawn('/usr/bin/sandbox-exec',[...Object.entries(params).flatMap(([n,v])=>['-D',n+'='+v]),'-p',profile,'/bin/bash','-c','export TMPDIR="$PWD/"; exec "$@"','r2',cmd,...args],{
  cwd,timeout:ms,killSignal:'SIGKILL',env:{HOME:cwd,TMPDIR:cwd+'/',TMP:cwd,TEMP:cwd,PWD:cwd,PATH:k+':/bin:/usr/bin',LANG:'en_US.UTF-8',CHROME,PI_OFFLINE:'1',PI_CODING_AGENT_DIR:cwd+'/agent',BRIDGE:sock}})
 p.stderr.on('data',b=>process.stderr.write(b))
 return p
}
export async function shell(name,script){
 const p=boxed(name,'/bin/bash',['-c',script])
 let text=''
 p.stdout.on('data',b=>text+=b)
 const [code,signal]=await once(p,'close')
 if(code!==0)throw Error(JSON.stringify({name,script,code,signal,text:text.slice(-500)}))
 return text.trim()
}
