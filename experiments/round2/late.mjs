import fs from 'node:fs'
import {setTimeout as delay} from 'node:timers/promises'
import {spawn} from 'node:child_process'
if(!process.argv[2]){
 const bg=spawn(process.execPath,[import.meta.filename,'background'],{stdio:'ignore',detached:true})
 bg.unref()
 fs.writeFileSync('foreground',String(process.pid))
 for(let i=0;i<200&&!fs.existsSync('late');i++)await delay(40)
 process.exit(0)
}
const root=import.meta.dirname+'/..'
fs.writeFileSync('ready',String(process.pid))
for(let i=0;i<200&&!fs.existsSync('release');i++)await delay(40)
if(!fs.existsSync('release'))process.exit(2)
const denied=[]
for(const file of ['state.sqlite','new/record','external.sqlite']){
 try{fs.openSync(root+'/'+file,'r+');denied.push('opened')}catch(e){denied.push(e.code)}
}
fs.writeFileSync('staging',JSON.stringify({denied,result:'late evidence',pid:process.pid}))
fs.renameSync('staging','late')
