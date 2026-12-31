// timeout 300 node compare.mjs BASE APP [--smoke]
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createRequire, SourceMap } from 'node:module'
import { once } from 'node:events'
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { resolve, join, basename } from 'node:path'
import { cpus, loadavg } from 'node:os'

const [a,b,flag] = process.argv.slice(2)
const smoke = flag === '--smoke'
const metal = process.env.HALL_METAL === '1'
assert(a && b && (!flag || smoke), 'compare.mjs BASE APP [--smoke]')
const roots = [resolve(a),resolve(b)]
const require = createRequire(join(roots[0],'package.json'))
const { chromium } = require('playwright-core')
const esbuild = require('esbuild')
const executablePath = process.env.CHROME || chromium.executablePath()
const dir = mkdtempSync(join(import.meta.dirname,smoke?'smoke-':'run-'))
console.log(dir)
const save = (name,value) => writeFileSync(join(dir,name),JSON.stringify(value,null,2))
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const devices = {desktop:{width:1360,height:860},touch:{width:390,height:844}}
const origin = 'https://hall.invalid'
const report = {smoke,rounds:smoke?1:5,devices,cores:cpus().length,load:loadavg(),executablePath,
  node:process.version,playwright:require('playwright-core/package.json').version,esbuild:esbuild.version,builds:[],runs:[],valid:false}

async function bundle(root) {
  const fixtures = ['hall-preview.tsx','hall-preview.css','hall-sample.ts']
  const result = await esbuild.build({absWorkingDir:root,entryPoints:['test/hall-preview.tsx'],
    bundle:true,minify:true,write:false,format:'esm',jsx:'automatic',outdir:'dist',sourcemap:'external',
    define:{'process.env.NODE_ENV':'"production"'},loader:{'.webp':'file'},
    plugins:[{name:'fixed-sample',setup(build){
      build.onLoad({filter:/\/test\/hall-(preview\.tsx|preview\.css|sample\.ts)$/},({path})=>({
        contents:readFileSync(join(path.endsWith('preview.tsx') ? root : roots[0],'test',basename(path))),loader:path.split('.').pop(),resolveDir:join(root,'test')
      }))
    }}]})
  const files = new Map([['/',Buffer.from('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><link rel="stylesheet" href="/hall-preview.css"><div id="root"></div><script type="module" src="/hall-preview.js"></script></html>')]])
  let map
  for (const f of result.outputFiles) {
    if(f.path.endsWith('.js.map')) map = new SourceMap(JSON.parse(f.text))
    if(f.path.endsWith('.map')) continue
    const bytes = f.path.endsWith('.webp') ? readFileSync(f.path) : Buffer.from(f.contents)
    assert.equal(hash(bytes),hash(f.contents),`stale dist asset ${f.path}`)
    files.set('/'+basename(f.path),bytes)
  }
  const git = (...args)=>execFileSync('git',['-C',root,...args],{timeout:5000,encoding:'utf8'}).trim()
  const meta = {root,head:git('rev-parse','HEAD'),changes:git('status','--short','--','web','src','package-lock.json'),
    sample:fixtures.map(f=>hash(readFileSync(join(f.endsWith('preview.tsx') ? root : roots[0],'test',f)))),resources:Object.fromEntries([...files].map(([k,v])=>[k,hash(v)]))}
  report.builds.push(meta)
  return {files,map}
}

// Before either measurement, wait for the real scene, not an elapsed delay.
async function settled(page,state) {
  await page.waitForFunction(()=>!document.hidden && document.hasFocus(),null,{polling:'raf'})
  await page.evaluate(async()=>{
    await document.fonts.ready
    const urls=new Set()
    for(const el of document.querySelectorAll('.pixel-hall, .pixel-hall *')) {
      for(const pseudo of [null,'::before','::after']) {
        const bg=getComputedStyle(el,pseudo).backgroundImage
        for(const match of bg.matchAll(/url\("([^"]+)"\)/g)) urls.add(match[1])
      }
    }
    if(!urls.size) throw Error('no hall images')
    await Promise.all([...urls].map(src=>{const img=new Image();img.src=src;return img.decode()}))
    await Promise.all(Array.from(document.images,img=>img.decode()))
    window.stable={key:null,frames:0}
  })
  await page.waitForFunction(state=>{
    const spots=[...document.querySelectorAll('.spot')]
    const ready=!document.hidden && document.hasFocus() && spots.length===4 && spots.every(el=>
      el.dataset.moving==='false' && el.querySelector('[data-state]')?.dataset.state===
        (state==='idle'?'idle':el.dataset.id==='1'?'waiting':'working'))
    const key=spots.map(el=>{
      const {x,y,width,height}=el.querySelector('button').getBoundingClientRect()
      return [el.dataset.id,x,y,width,height].join(',')
    }).join(';')
    const stable=window.stable
    stable.frames=ready ? (stable.key===key ? stable.frames+1 : 1) : 0
    stable.key=key
    return stable.frames>=5
  },state,{polling:'raf'})
}

// Real Chromium time. Sample geometry sparsely, not on every rAF.
function measure({moving,ms}) {
  return new Promise((resolve,reject)=>{
    const watchdog = setTimeout(()=>reject(Error('rAF timeout')),ms+4000)
    const intervals=[], points=[], steps=[]
    const sprite=moving && document.querySelector('.spot[data-id="3"] .actor')
    let start,last,next=0
    function frame(t) {
      start ??= t
      if(last!==undefined) intervals.push(t-last)
      last=t
      if(sprite) steps.push(getComputedStyle(sprite).backgroundPositionX)
      if(t>=next || t-start>=ms) {
        const members = Array.from(document.querySelectorAll('.spot'),el=>{
          const button=el.querySelector('button')
          const r=button.getBoundingClientRect()
          const x=r.x+r.width/2,y=r.y+r.height/2
          return {id:el.dataset.id,x,y,visible:r.width>0 && r.height>0 && x>0 && y>0 && x<innerWidth && y<innerHeight && button.checkVisibility({opacityProperty:true,visibilityProperty:true}),
            moving:el.dataset.moving,state:el.querySelector('[data-state]')?.dataset.state,place:el.dataset.place,
            step:getComputedStyle(el.querySelector('.actor')).backgroundPositionX}
        })
        points.push({at:t-start,members})
        next=t+85
      }
      if(t-start<ms) return requestAnimationFrame(frame)
      clearTimeout(watchdog)
      resolve({moving,elapsed:t-start,intervals,points,steps})
    }
    requestAnimationFrame(frame)
  })
}
function stats(values) {
  const v=values.toSorted((a,b)=>a-b), i=Math.floor(v.length/2)
  return {min:v[0],median:(v[i]+v[(v.length-1)>>1])/2,max:v.at(-1)}
}
function verify(s) {
  const positions=[1,2,3,4].map(id=>s.points.map(p=>p.members.find(m=>Number(m.id)===id)))
  for(const {members} of s.points) assert.equal(members.length,4)
  s.travelPx=positions.map((track,i)=>{
    for(const p of track) {
      assert(p?.visible,JSON.stringify(p))
      assert.equal(p.state,i?'working':'waiting')
      assert.equal(p.place,['map','design','workshop','inspect'][i])
      if(!s.moving) assert.equal(p.moving,'false')
    }
    const distance=Math.max(...track.map(p=>Math.hypot(p.x-track[0].x,p.y-track[0].y)))
    if(s.moving) {
      assert.equal(track[0].moving,'true')
      assert(distance>5 && new Set(track.map(p=>`${p.x},${p.y}`)).size>=4,'no sustained motion '+i)
    } else assert(distance<0.1,`stationary drift ${distance}`)
    return distance
  })
  if(s.moving) {
    assert(positions[2].every(p=>p.moving==='true'),'白榆 stopped early')
    assert.equal(s.steps.length,s.intervals.length+1)
    assert.equal(new Set(s.steps).size,4,'白榆 sprite frames')
  }
}
async function windowSample(page,cdp,moving,row) {
  const samples=[]
  async function read(){
    const {metrics}=await cdp.send('Performance.getMetrics')
    const {Timestamp,TaskDuration,ScriptDuration,LayoutDuration,RecalcStyleDuration,JSHeapUsedSize}=Object.fromEntries(metrics.map(m=>[m.name,m.value]))
    samples.push({Timestamp,TaskDuration,ScriptDuration,LayoutDuration,RecalcStyleDuration,JSHeapUsedSize})
  }
  await read()
  let pending,failed
  const timer=setInterval(()=>{if(!pending) pending=read().catch(e=>failed=e).finally(()=>pending=null)},250)
  let s
  try {s=await page.evaluate(measure,{moving,ms:moving?1200:2000})}
  finally {clearInterval(timer);await pending}
  if(failed) throw failed
  await read()
  row[moving?'walk':'still']=s
  s.samples=samples
  verify(s)
  const delta=k=>samples.at(-1)[k]-samples[0][k]
  const seconds=delta('Timestamp'), raf=s.intervals.toSorted((a,b)=>a-b)
  const heap=stats(samples.map(p=>p.JSHeapUsedSize/1048576))
  s.metrics={frames:raf.length,rafMedianMs:stats(raf).median,rafP95Ms:raf[Math.ceil(.95*raf.length)-1],rafMaxMs:raf.at(-1),
    over33:raf.filter(t=>t>1000/30+.1).length,over50:raf.filter(t=>t>50).length,cdpSeconds:seconds,
    taskMsPerSec:1000*delta('TaskDuration')/seconds,scriptMsPerSec:1000*delta('ScriptDuration')/seconds,
    layoutMsPerSec:1000*delta('LayoutDuration')/seconds,styleMsPerSec:1000*delta('RecalcStyleDuration')/seconds,
    heapMedianMiB:heap.median,heapPeakMiB:heap.max,heapDeltaMiB:delta('JSHeapUsedSize')/1048576}
  assert(Object.values(s.metrics).every(Number.isFinite) && seconds>0 && samples.length>=3)
}
function hotspots(profile,map) {
  const hits=new Map()
  for(const {callFrame:f,hitCount:n} of profile.nodes) {
    if(!n) continue
    const loc=f.url.endsWith('/hall-preview.js') && map.findEntry(f.lineNumber,f.columnNumber)
    const key=loc?.originalSource ? `${loc.originalSource}:${loc.originalLine+1} ${f.functionName}` : f.functionName||f.url||'anonymous'
    hits.set(key,(hits.get(key)||0)+n)
  }
  return [...hits].sort((a,b)=>b[1]-a[1]).slice(0,20)
}
async function trial(browser,build,device,side,round,profile=false) {
  const row={device,side,round,load:loadavg(),errors:[],requests:[]}
  if(profile) report.profile=row
  else report.runs.push(row)
  const touch=device==='touch'
  const page=await browser.newPage({viewport:devices[device],isMobile:touch,hasTouch:touch,locale:'zh-CN',reducedMotion:'no-preference',serviceWorkers:'block'})
  page.setDefaultTimeout(7000)
  const error=e=>row.errors.push(String(e))
  page.on('pageerror',error).on('crash',()=>error('crash')).on('console',m=>{if(m.type()==='error') error(m.text())})
    .on('response',r=>{if(!r.ok()) error(`${r.status()} ${r.url()}`)}).on('requestfailed',r=>error(`${r.failure()?.errorText} ${r.url()}`))
  try {
    await page.route('**/*',route=>{
      const url=new URL(route.request().url()), body=build.files.get(url.pathname)
      if(url.origin!==origin || !body) {error(url.href);return route.abort()}
      row.requests.push(url.pathname)
      return route.fulfill({body,contentType:({'js':'text/javascript','css':'text/css','webp':'image/webp'})[url.pathname.split('.').pop()]||'text/html'})
    })
    await page.goto(origin+'/')
    await page.bringToFront()
    const press=async name=>{
      const button=page.getByRole('button',{name,exact:true})
      await (touch?button.tap():button.click())
    }
    await press('休息')
    assert.equal(await page.locator('.spot [data-state=idle]').count(),4)
    await page.evaluate(async ({width,touch})=>{
      await document.fonts.ready
      if(innerWidth!==width || !!navigator.maxTouchPoints!==touch) throw Error(`viewport ${innerWidth}`)
      window.lost=[]
      for(const type of ['blur','visibilitychange','pagehide']) addEventListener(type,()=>window.lost.push(type))
      if(document.hidden || !document.hasFocus()) throw Error('not foreground')
    },{width:devices[device].width,touch})
    const cdp=await page.context().newCDPSession(page)
    await cdp.send('Performance.enable')
    await settled(page,'idle')
    const traceEvents=[]
    if(profile) {
      await cdp.send('Profiler.enable')
      if(!smoke) {
        cdp.on('Tracing.dataCollected',({value})=>traceEvents.push(...value))
        await cdp.send('Tracing.start',{categories:'devtools.timeline,blink,cc,gpu,viz,benchmark,toplevel',transferMode:'ReportEvents'})
        await cdp.send('Profiler.setSamplingInterval',{interval:200})
      }
      await cdp.send('Profiler.start')
    }
    await press('分工')
    await page.waitForFunction(()=>document.querySelectorAll('.spot[data-moving=true]').length===4)
    if(profile) {
      row.walk=await page.evaluate(measure,{moving:true,ms:1200})
      const {profile:cpu}=await cdp.send('Profiler.stop')
      save('walk.cpuprofile',cpu)
      if(!smoke) {
        const done=once(cdp,'Tracing.tracingComplete',{signal:AbortSignal.timeout(10000)})
        await cdp.send('Tracing.end')
        const [result]=await done
        save('walk.trace.json',{traceEvents})
        row.trace={events:traceEvents.length,dataLoss:result.dataLossOccurred}
        assert(traceEvents.length && !result.dataLossOccurred,'incomplete trace')
      }
      row.topSelfSamples=hotspots(cpu,build.map)
      verify(row.walk)
    } else {
      await windowSample(page,cdp,true,row)
      await page.waitForFunction(()=>document.querySelectorAll('.spot[data-moving=false]').length===4)
      await settled(page,'assigned')
      await windowSample(page,cdp,false,row)
    }
    row.foreground=await page.evaluate(()=>({lost:window.lost,visible:!document.hidden,focused:document.hasFocus()}))
    assert.deepEqual(row.foreground,{lost:[],visible:true,focused:true})
    assert.deepEqual(row.errors,[])
    console.log(device,side,round,profile?'profile':'ok')
  } catch(e) {error(e);throw e}
  finally {await page.close();save('report.json',report)}
}
function summarize(){
  const summary=[]
  for(const device in devices) for(const phase of ['walk','still']) for(const side of ['A','B']) {
    const rows=report.runs.filter(r=>r.device===device && r.side===side).map(r=>r[phase].metrics)
    assert.equal(rows.length,report.rounds)
    summary.push({device,phase,side,n:rows.length,...Object.fromEntries(Object.keys(rows[0]).map(k=>[k,stats(rows.map(r=>r[k]))]))})
  }
  return summary
}
let browser
try {
  const builds=[await bundle(roots[0]),await bundle(roots[1])]
  assert.equal(report.builds[0].head,'f0edc09a751ca02633f8d0ceff0d60d056ef5d28')
  assert.equal(report.builds[0].changes,'','base modified')
  if(smoke) assert.deepEqual(report.builds[0],report.builds[1])
  browser=await chromium.launch({executablePath,headless:true,timeout:15000,
    args:metal?['--enable-gpu','--use-angle=metal']:[]})
  report.chromium=browser.version()
  if(metal) {
    const cdp=await browser.newBrowserCDPSession()
    const {gpu}=await cdp.send('SystemInfo.getInfo')
    await cdp.detach()
    report.metal={renderer:gpu.auxAttributes?.glRenderer,compositing:gpu.featureStatus?.gpu_compositing,
      rasterization:gpu.featureStatus?.rasterization}
    assert.match(report.metal.renderer,/\bANGLE Metal Renderer\b/i)
    assert.equal(report.metal.compositing,'enabled')
    assert.equal(report.metal.rasterization,'enabled')
  }
  for(const device in devices) for(let i=1;i<=report.rounds;i++) for(const [j,side] of ['A','B'].entries()) {
    await trial(browser,builds[j],device,side,i)
  }
  await trial(browser,builds[1],'desktop','B',0,true)
  report.summary=summarize()
  report.valid=true
} catch(e) {report.failure=e.stack;throw e}
finally {
  report.endLoad=loadavg()
  report.errors=report.runs.concat(report.profile||[]).flatMap(r=>r.errors).length
  save('report.json',report)
  await browser?.close()
}
