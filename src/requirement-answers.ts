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

// Only an actual, unambiguous pair in the visible question gives 前者/后者 meaning.
function visiblePair(question: string, labels: string[]) {
  if (labels.length !== 2 || /[？?\n]/.test(question.trim().replace(/[？?]$/, ''))) return
  const pairs = question.split(/[，,。；;]/).flatMap(clause => {
    const sides = clause.split(/[」”】]?\s*(?:还是|或者?|、|\/)\s*[「“【]?/)
    if (sides.length !== 2) return []
    return [labels, labels.toReversed()].filter(([a, b]) => sides[0].endsWith(a) && sides[1].startsWith(b))
  })
  if (pairs.length === 1) return pairs[0]
}

// Bind to the exact wording and version supplied to the asking Run, not a
// fresh read when the tool finishes. Linked items belong to their source Task.
export function choicesFor(taskId: number, items: Requirement[], question: string, input: Static<typeof requirementQuestion>): RequirementChoice[] {
  const { key, quote, options } = input
  const targets = items.filter(i => i.sourceId === taskId && (!key || i.key === key) && i.text.includes(quote))
  if (!targets.length || targets.some(i => i.text.indexOf(quote) !== i.text.lastIndexOf(quote))) {
    throw Error('请核对本工作要求编号，quote 须能唯一定位要替换的原文片段')
  }
  const pair = visiblePair(question, options.map(o => o.answer.trim()))
  const ordered = pair && pair[0] !== options[0].answer.trim() ? options.toReversed() : options
  return targets.flatMap(item => ordered.map(({ answer, replacement }) => ({ key: item.key, decision: item.decision, before: item.text,
    answer: answer.trim(), text: item.text.replace(quote, () => replacement) })))
}

export function selectedRequirement(choices: RequirementChoice[], answer: string, question: string) {
  // Only a complete selection counts. Mentioning an option in a suggestion,
  // receipt or one-off instruction is not a decision.
  const labels = [...new Set(choices.map(c => c.answer))]
  const plain = answer.replace(/[。！!]+$/, '').trim()
  const short = labels.includes(plain) ? plain : plain.replace(/^(?:我)?选(?:择)?\s*/, '')
  const impacts = (options: RequirementChoice[]) => options.map(c => `「${c.key}：${c.answer}」将采用「${c.text}」`).join('；')
  let label = short
  if (!labels.includes(short) && (short === '前者' || short === '后者')) {
    const pair = visiblePair(question, labels)
    if (!pair) throw Error(`无法确定选项顺序，请明确选择：${impacts(choices)}。未更改要求或启动执行`)
    label = pair[short === '前者' ? 0 : 1]
  }
  const matches = choices.filter(c => c.answer === label || `${c.key}：${c.answer}` === short)
  if (matches.length > 1) throw Error(`请区分要改的要求：${impacts(matches)}。未更改要求或启动执行`)
  return matches[0]
}
