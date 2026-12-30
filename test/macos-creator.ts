// Disposable workspace creator. Never target any PID received from the host.
import { openWorkspace } from '../src/development.ts'

const [dir, project, revision, script] = process.argv.slice(2)
const box = await openWorkspace(dir, crypto.randomUUID(), project, JSON.parse(revision))
const work = (await box.command('pwd')).text.trim()
process.once('message', () => process.kill(process.pid, 'SIGKILL'))
try {
  await box.command(script, undefined, 5, data => process.send!({ work, pids: data.toString().trim() }))
} finally {
  await box.close()
  process.disconnect!()
}
