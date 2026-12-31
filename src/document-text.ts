import { isUtf8 } from 'node:buffer'

// 不把二进制中的片段或解码器补出的替换字符当成文档原文。
export function documentText(bytes: Buffer) {
  if (bytes.includes(0) || !isUtf8(bytes)) throw Error('文档内容不可读')
  return bytes.toString('utf8')
}
