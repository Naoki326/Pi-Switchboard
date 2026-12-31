import { Type, type Static } from 'typebox'
import type { Requirement } from './requirements.ts'

const text = Type.String({ pattern: '\\S' })
export const requirementQuestion = Type.Object({
  key: Type.Optional(text), quote: text,
  options: Type.Array(Type.Object({ answer: text, replacement: text }), { minItems: 2 }),
})

export interface RequirementChoice {
  key: string; decision: number; before: string; answer: string; text: string
}

// Bind to the exact wording and version supplied to the asking Run, not a
// fresh read when the tool finishes. Linked items belong to their source Task.
export function choicesFor(taskId: number, items: Requirement[], question: string, input: Static<typeof requirementQuestion>): RequirementChoice[] {
  const { key, quote, options } = input
  const targets = items.filter(i => i.sourceId === taskId && (!key || i.key === key) && i.text.includes(quote))
  if (!targets.length || targets.some(i => i.text.indexOf(quote) !== i.text.lastIndexOf(quote))) {
    throw Error('请核对本工作要求编号，quote 须能唯一定位要替换的原文片段')
  }
  // For 前者/后者 the visible question, not the tool argument order, is authoritative.
  const ordered = options.every(o => question.includes(o.answer.trim()))
    ? options.toSorted((a, b) => question.indexOf(a.answer.trim()) - question.indexOf(b.answer.trim())) : options
  return targets.flatMap(item => ordered.map(({ answer, replacement }) => ({ key: item.key, decision: item.decision, before: item.text,
    answer: answer.trim(), text: item.text.replace(quote, () => replacement) })))
}

export function selectedRequirement(choices: RequirementChoice[], answer: string) {
  // Only a complete selection counts. Mentioning an option in a suggestion,
  // receipt or one-off instruction is not a decision.
  const labels = [...new Set(choices.map(c => c.answer))]
  const plain = answer.replace(/[。！!]+$/, '').trim()
  const short = labels.includes(plain) ? plain : plain.replace(/^(?:我)?选(?:择)?\s*/, '')
  let label = short
  if (labels.length === 2 && short === '前者') label = labels[0]
  if (labels.length === 2 && short === '后者') label = labels[1]
  const matches = choices.filter(c => c.answer === label || `${c.key}：${c.answer}` === short)
  if (matches.length > 1) {
    const impact = matches.map(c => `「${c.key}：${c.answer}」将采用「${c.text}」`).join('；')
    throw Error(`请区分要改的要求：${impact}。未更改要求或启动执行`)
  }
  return matches[0]
}
