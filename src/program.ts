import type { DatabaseSync } from 'node:sqlite'
import { StringDecoder } from 'node:string_decoder'
import { openWorkspace, type Workspace } from './development.ts'
import type { Program } from './workflows.ts'

export async function runProgram(db: DatabaseSync, dir: string, id: string, project: string,
  workspace: Workspace, { step, input, attempt }: Program, signal: AbortSignal, touch: () => void) {
  const prefix = "export SWITCHBOARD_INPUT='" + input.replaceAll("'", "'\\''") +
    "' SWITCHBOARD_ATTEMPT=" + attempt + '\n'
  const update = db.prepare('UPDATE runs SET lastActivity=?,output=? WHERE id=?')
  let output = ''
  async function command(box: Workspace, script: string, phase: string) {
    signal.throwIfAborted()
    const decoder = new StringDecoder()
    const activity = phase + ' · 第 ' + attempt + ' 次'
    output += activity + '\n'
    update.run(activity, output, id)
    let lastWrite = 0
    let tail = ''
    const flush = () => update.run(activity, output + tail, id)
    try {
      const { code } = await box.command(prefix + script, signal, step.timeoutSeconds, chunk => {
        touch()
        tail = (tail + decoder.write(chunk)).slice(-16384)
        if (Date.now() - lastWrite < 1000) return
        lastWrite = Date.now()
        // Stream callbacks can outlive the calling stack. The final write below is authoritative.
        try { flush() } catch (error) { console.error('程序进度未写入', id, error) }
      })
      if (code !== 0) throw Error(phase + '失败，退出码 ' + code)
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('timeout:')) throw Error(phase + '超时')
      throw error
    } finally {
      output += tail + decoder.end() + '\n'
      update.run(activity, output, id)
    }
  }
  await command(workspace, step.text, '运行本地程序')
  signal.throwIfAborted()
  const candidate = await workspace.snapshot()
  const check = await openWorkspace(dir, crypto.randomUUID(), project, candidate)
  try {
    await command(check, step.verify, '核验程序产物')
    signal.throwIfAborted()
    update.run('程序产物核验通过', output + '核验通过 · ' + candidate.tree, id)
    return candidate
  } finally {
    await check.close()
  }
}
