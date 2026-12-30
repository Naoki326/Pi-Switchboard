// Shared by the composer hint and server. Match only the user's entire new
// message, never a tool result, a stored conversation or an assistant reply.
export type Decision = 'start' | 'record' | 'cancel'
export function handoffCommand(text: string): Decision | undefined {
  const value = text.trim().replace(/[。！!]$/, '')
  if (['确认交办', '确认推进', '确认启动'].includes(value)) return 'start'
  if (['仅建档', '只建档', '确认仅建档'].includes(value)) return 'record'
  if (value === '取消交办') return 'cancel'
}
