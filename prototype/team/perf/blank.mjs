import assert from 'node:assert/strict'
import {chromium} from 'playwright-core'
const b=await chromium.launch({executablePath:process.env.CHROME,headless:true,timeout:15000,args:['--enable-gpu','--use-angle=metal']})
try {
  const {gpu}=await (await b.newBrowserCDPSession()).send('SystemInfo.getInfo')
  assert.match(gpu.auxAttributes.glRenderer,/ANGLE Metal Renderer/)
  assert.equal(gpu.featureStatus.gpu_compositing,'enabled')
  assert.equal(gpu.featureStatus.rasterization,'enabled')
  const runs=[]
  for(let i=0;i<5;i++) {
    const p=await b.newPage({viewport:{width:1360,height:860},locale:'zh-CN',serviceWorkers:'block'})
    await p.bringToFront()
    const errors=[]
    p.on('pageerror',e=>errors.push(String(e)))
    const intervals=await p.evaluate(()=>new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error('timeout')),7500)
      const frames=[]
      function frame(t){
        if(document.hidden || !document.hasFocus() || document.body.childElementCount) return reject(Error('not foreground or not blank'))
        frames.push(t)
        if(frames.length<6 || t-frames[5]<2000) return requestAnimationFrame(frame)
        clearTimeout(timer)
        resolve(frames.slice(6).map((v,i)=>v-frames[i+5]))
      }
      requestAnimationFrame(frame)
    }))
    assert.deepEqual(errors,[])
    const s=intervals.toSorted((a,b)=>a-b)
    runs.push({median:(s[s.length>>1]+s[(s.length-1)>>1])/2,intervals})
    await p.close()
  }
  console.log(JSON.stringify({browser:b.version(),renderer:gpu.auxAttributes.glRenderer,runs},null,2))
} finally {await b.close()}
