// Rebuild the offline reader from the exact saved bytes, without replaying Pi.
import fs from 'node:fs'
import assert from 'node:assert/strict'
import {hash} from './box.mjs'
import {pageData} from './cut.mjs'
const evidence=import.meta.dirname+'/evidence/'
const receipt=name=>JSON.parse(fs.readFileSync(evidence+name+'.json'))
const catalog={}
for(const rev of ['R1','R2']){
 const movie=fs.readFileSync(evidence+rev+'.webm')
 const r=receipt(rev)
 assert.equal(hash(movie),r.sha)
 for(const clip of r.clips)assert.equal(hash(fs.readFileSync(clip.path)),clip.sha)
 catalog[rev]={...r,src:'data:video/webm;base64,'+movie.toString('base64')}
}
const {pointed}=receipt('rpc')
assert.equal(pointed[0].sha,catalog.R1.sha)
assert.equal(hash(fs.readFileSync('docs/evidence/artifact-reader/AR-18/reopen-b7.csv')),pointed[1].sha)
fs.mkdirSync('.scratch',{recursive:true})
const dir=fs.mkdtempSync('.scratch/r2-reader-')
const {html}=pageData(catalog,dir)
const path=dir+'/review.html'
fs.writeFileSync(path,html.replace('/*REPLY*/null',JSON.stringify(pointed)))
console.log(path)
