export function compareExports() {
  const records = [{ id: 1, title: '导出,示例', done: true }, { id: 2, title: '工作记录', done: false }]
  const csv = ['id,title,done', ...records.map(r => `${r.id},"${r.title}",${r.done}`)].join('\r\n')
  const json = JSON.stringify(records)
  const csvBytes = Buffer.byteLength(csv)
  const jsonBytes = Buffer.byteLength(json)
  const evidence = [
    `CSV · ${csvBytes} 字节`, csv, '', `JSON · ${jsonBytes} 字节`, json,
  ].join('\n')
  const output = [
    '已对同一组工作记录做两次 UTF-8 序列化，样本含中文、逗号和布尔值。',
    `CSV · ${csvBytes} 字节\n适合用表格查看。标题里的逗号需要引号保护，读回时需约定 done 列的类型。`,
    `JSON · ${jsonBytes} 字节\n适合程序交换。字段名随记录重复，但能保留布尔类型，也方便将来添加嵌套字段。`,
    '建议 · 主要用于人工筛选时选 CSV；需要无损回读类型时选 JSON。样本大小不代表实际项目的导出性能。',
  ].join('\n\n')
  return { evidence, output }
}
