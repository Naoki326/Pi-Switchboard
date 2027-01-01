import { isAbsolute } from 'node:path'

export function piArgs(bridgePath: string, execution?: { kind: 'execution'; sessionFile: string; skillFile?: string }): string[] {
  const args = ['--mode', 'rpc', '--offline', '--no-approve', '--no-context-files',
    '--no-extensions', '--no-mcp', '--no-prompt-templates', '--no-skills', '--no-themes', '-e', bridgePath]
  if (!execution) return [...args, '--no-session', '--no-tools', '--model', 'switchboard/trial']
  if (!isAbsolute(execution.sessionFile)) throw Error('Pi 会话必须指定完整路径')
  if (execution.skillFile !== undefined) {
    if (!isAbsolute(execution.skillFile)) throw Error('Pi 方法必须指定完整路径')
    args.push('--skill', execution.skillFile)
  }
  return [...args, '--session', execution.sessionFile, '--no-builtin-tools', '--model', 'switchboard/execution']
}
