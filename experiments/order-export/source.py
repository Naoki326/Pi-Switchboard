import json
import random
import signal
import sys
import tempfile
from pathlib import Path

signal.signal(signal.SIGALRM, lambda *_: sys.exit('生成 A 超时'))
signal.alarm(10)
repo = Path(__file__).resolve().parents[2]
b7 = (repo / 'docs/evidence/artifact-reader/AR-18/reopen-b7.csv').read_text(encoding='utf-8')
rows = [{
    'id': f'DD-{900 + k:04}',
    'time': f'2026-12-12 14:{59 - (k - 1) // 7:02}',
    'region': '华北' if k % 5 == 0 else '华东',
    'status': '已退款' if k % 6 == 0 else '已付款',
    'amount': f'{((k * 9701) % 70000 + 700) / 100:.2f}',
} for k in range(1, 28)]
random.Random(103).shuffle(rows)
raw = json.dumps(rows, ensure_ascii=False, separators=(',', ':'))

run = Path(tempfile.mkdtemp(prefix='order-export-')).resolve()
out = run / 'orders-start'
out.mkdir()
(run / 'orders-original.json').write_text(raw, encoding='utf-8')
(out / 'data.js').write_text(f'const orders={raw};\nconst timings={json.dumps(b7)};\n', encoding='utf-8')
(run / 'orders-original.json').chmod(0o400)
(out / 'data.js').chmod(0o400)

(out / 'orders.js').write_text('''const columns = ['订单编号','下单时间','区域','状态','金额（元）']
const pageSize = 4
function listOrders(region) {
  return orders.filter(row=>region==='全部'||row.region===region)
    .sort((a,b)=>b.time.localeCompare(a.time)||a.id.localeCompare(b.id))
}
function pageAt(rows,page) { return rows.slice(page*pageSize,(page+1)*pageSize) }
function asRow(o){ return [o.id,o.time,o.region,o.status,o.amount].join(',') }
function csv(rows){ return [columns.join(','),...rows.map(asRow)].join('\\r\\n')+'\\r\\n' }
function legacyExport(region,page) { return csv(pageAt(listOrders(region),page)) }
function exportOrders(region) {
  const rows = listOrders(region), result=[]
  for(let offset=0;offset<rows.length;offset+=pageSize){
    const start = offset && rows[offset-1].time===rows[offset].time ? offset-1 : offset
    result.push(...rows.slice(start,start+Math.min(pageSize,rows.length-offset)))
  }
  return csv(result)
}
function exportTimings(width) {
  const [head,...rows] = timings.trim().split(/\\r?\\n/)
  return [head,...rows.slice(0,100).filter(row=>row.split(',')[1]===width)].join('\\n')+'\\n'
}
''', encoding='utf-8')
(out / 'index.html').write_text('''<!doctype html><html lang="zh-CN"><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self' 'unsafe-inline';style-src 'unsafe-inline'"><title>订单明细 · 隔离试用</title>
<style>*{box-sizing:border-box}body{background:#f8f7f2;color:#292f2a;margin:32px auto;max-width:920px;padding:0 16px;font:16px/1.6 system-ui}small,footer{color:#54665e}h1{margin:.35em 0;font-weight:650}button,select{font:inherit;color:inherit;background:white;border:1px solid #cccac2;min-height:44px;padding:7px 12px;border-radius:6px}button{cursor:pointer}button:disabled{opacity:.5}strong{font-weight:650}nav,footer,section{display:flex;align-items:center;gap:10px;justify-content:space-between;flex-wrap:wrap}.primary{background:#146550;border-color:#146550;color:white}main{background:white;border:1px solid #dddad2;border-radius:10px;margin:18px 0}article{display:grid;grid-template-columns:1fr 1.5fr 1fr 1fr 1fr;gap:12px;padding:20px 16px;border-bottom:1px solid #eeebe5}article:last-child{border:0}article :last-child{text-align:right;font-variant-numeric:tabular-nums}section{margin-top:36px;padding-top:16px;border-top:1px solid #cccac2}@media(max-width:630px){article{grid-template-columns:1fr 1fr 1fr;gap:3px 6px;padding:12px}article time{grid-column:2/4;text-align:right;font-size:14px}body{margin:20px auto}main{margin:12px 0}nav{gap:6px}button{font-size:15px}}</style>
<small>隔离试用　/　合成订单</small><h1>订单明细</h1>
<nav><label>区域 <select id="region"><option>华东</option><option>华北</option><option>西南</option><option>全部</option></select></label><button class="primary" id="download">导出全部筛选结果</button></nav>
<main id="items"></main><footer><span id="count"></span><div><button id="prev">上一页</button> <button id="next">下一页</button></div></footer>
<section><div><strong>浏览性能记录 · B7</strong><br><small>筛选宽度 390 像素，保留原表顺序</small></div><button id="timing">导出 390 样本</button></section>
<script src="data.js"></script><script src="orders.js"></script><script>
const $=id=>document.getElementById(id);let page=0
function paint(){const rows=listOrders($('region').value);$('items').innerHTML=pageAt(rows,page).map(o=>`<article><strong>${o.id}</strong><time>${o.time}</time><span>${o.region}</span><span>${o.status}</span><b>¥${o.amount}</b></article>`).join('')||'<article>无匹配订单</article>';$('prev').disabled=page===0;$('next').disabled=(page+1)*pageSize>=rows.length;$('count').textContent=`共 ${rows.length} 单 · 第 ${page+1} 页`}
function save(name,content){const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([content],{type:'text/csv;charset=utf-8'}));a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000)}
$('region').onchange=()=>{page=0;paint()};$('next').onclick=()=>{page++;paint()};$('prev').onclick=()=>{page--;paint()};$('download').onclick=()=>save('orders.csv',exportOrders($('region').value));$('timing').onclick=()=>save('performance.csv',exportTimings('390'));paint()
</script></html>''', encoding='utf-8')
print(run)
