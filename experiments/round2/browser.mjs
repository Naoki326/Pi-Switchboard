import {chromium} from 'playwright-core'
import fs from 'node:fs'
import http from 'node:http'
import assert from 'node:assert/strict'
const browser=await chromium.launchPersistentContext('',{executablePath:process.env.CHROME,timeout:6000,
 viewport:{width:1220,height:960},args:['--disable-gpu','--in-process-gpu','--single-process','--browser-subprocess-path='+process.env.CHROME]})
try{
 const page=browser.pages()[0]
 page.setDefaultTimeout(3600)
 page.on('pageerror',e=>console.error(e.message))
 await page.route('**/*',async route=>{
  if(route.request().url()!=='http://preview.invalid/')return route.abort()
  const res=await new Promise((resolve,reject)=>http.get({socketPath:'page.sock',agent:false,path:'/'},resolve).on('error',reject))
  const chunks=[]
  for await(const chunk of res)chunks.push(chunk)
  await route.fulfill({contentType:'text/html; charset=utf-8',body:Buffer.concat(chunks)})
 })
 await page.goto('http://preview.invalid/')
 const at=async text=>page.locator('#status').filter({hasText:text}).waitFor()
 await at('R1　帧 15')
 const click=s=>page.locator('#'+s).click()
 const body=async kind=>{
  const el=page.locator('#msg').filter({hasText:kind})
  await el.waitFor()
  return JSON.parse(await el.textContent())
 }
 if(process.argv[2]==='return'){
  const refs=JSON.parse(fs.readFileSync('refs.json'))
  await page.evaluate(r=>window.restore(r),refs)
  await click('v2');await at('R2　帧 0')
  await page.selectOption('#widths','1440')
  const btn=page.locator('#reply button')
  await btn.first().click()
  await at('R1　帧 15')
  await btn.last().click()
  assert.equal(+await page.locator('.chosen td').first().textContent(),refs[1].row)
  assert.equal(await page.inputValue('#widths'),refs[1].width)
  await page.screenshot({path:'return.png'})
  const inputs=page.locator('#inputs button')
  assert.equal(await inputs.count(),2)
  for(let i=0;i<2;i++){
   await inputs.nth(i).click()
   const data=await page.locator('#photo').evaluate(async img=>{await img.decode();return img.src})
   const {createHash}=await import('node:crypto')
   const digest=createHash('sha256').update(Buffer.from(data.split(',')[1],'base64')).digest('hex')
   const path=await page.textContent('#which')
   console.log(path,digest)
   if(!i)await page.screenshot({path:'original.png'})
   await page.locator('#original button').click()
  }
  await click('unplug')
  await btn.first().click()
  console.log(await page.textContent('#proof'))
  assert.equal(await page.locator('video').count(),0)
  const sha=await page.evaluate(async()=>{
   const bytes=await (await fetch(document.querySelector('#raw a').href)).arrayBuffer()
   return Array.from(new Uint8Array(bytes.slice(0,4)))
  })
  assert.deepEqual(sha,[26,69,223,163])
 }else{
  const drop=page.locator('#drop')
  await page.locator('#shot').dragTo(drop)
  await page.locator('#list tr').nth(1).locator('td').first().dragTo(drop)
  await click('send')
  await at('R2　帧 15')
  const selected=await body('explicit')
  assert.equal(selected.refs.length,2)
  const late={inputs:await page.textContent('#inputs'),row:+await page.locator('#list tr').nth(1).locator('td').first().textContent()}
  await page.screenshot({path:'sent.png'})
  await page.locator('video').evaluate(v=>v.play())
  await page.waitForFunction(()=>document.getElementById('film').currentTime>1.8)
  await click('send')
  await at('R1　帧 15')
  const implicit=await body('implicit')
  assert.equal(implicit.refs[0].revision,'R2')
  assert(implicit.refs[0].frame>15)
  fs.writeFileSync('messages.json',JSON.stringify({selected,late,implicit}))
  console.log('dragged and switched',late,implicit.refs[0].frame)
 }
}finally{await browser.close()}
