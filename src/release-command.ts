// Only an entire, direct user command is an authorization. Never scan model
// output, quoted text, shared notes or the rest of a conversation for consent.
const action = '(?:请)?(?:直接)?(?:给我|帮我)?(?:直接)?(?:上线|部署到正式环境|发布到正式环境)'
const ending = '(?:啊|吧|呀)?[！!。]?'
const selected = new RegExp('^' + action + '(?:此版本|这个版本|当前版本|这一版|这版)?' + ending + '$')
const addressed = new RegExp('^' + action + '\\s*(?:工作\\s*)?[#＃](\\d+)(?:\\s+(?:版本\\s*)?([a-fA-F0-9]{7,40}))?' + ending + '$')

export function isReleaseCommand(text: string) {
  return selected.test(text.trim())
}

export function addressedRelease(text: string) {
  const parts = text.trim().split(/[，,]\s*冲突交给你处理[。！!]?$/)
  const match = addressed.exec(parts[0])
  return match && { taskId: Number(match[1]), prefix: match[2]?.toLowerCase(), ...(parts.length > 1 && { repair: true }) }
}
