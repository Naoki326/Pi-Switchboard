export function piArgs(bridgePath: string): string[] {
  return ['--mode', 'rpc', '--offline', '--no-session', '--no-approve', '--no-context-files',
    '--no-extensions', '--no-mcp', '--no-prompt-templates', '--no-skills', '--no-themes', '--no-tools',
    '-e', bridgePath, '--model', 'switchboard/trial']
}
