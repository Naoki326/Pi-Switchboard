import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const web = resolve(process.env.P0_WEB || join(homedir(), 'AppData/Roaming/npm/node_modules/@agegr/pi-web'));
export const root = mkdtempSync(join(tmpdir(), 'switchboard-p0-'));
export const agent = join(root, 'agent');
export const cwd = join(root, 'work');
export const app = join(root, 'web');
const temp = join(root, 'temp');
for (const dir of [cwd, app, temp]) mkdirSync(dir);
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const version = path => json(join(path, 'package.json')).version;
export const versions = { node: process.version, web: version(web),
  sdk: version(join(web, 'node_modules/@earendil-works/pi-coding-agent')),
  build: readFileSync(join(web, '.next/BUILD_ID'), 'utf8') };
assert.equal(versions.web, '0.25.0');
assert.equal(versions.sdk, '1.11.0');

export function record(item) {
  console.log(JSON.stringify(item));
}
export function entries(file) {
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
}
export function transcript(file) {
  return entries(file).filter(e => e.type === 'message').map(({message: m}) => ({
    role: m.role, text: typeof m.content === 'string' ? m.content : m.content.map(c => c.text).join(''), stop: m.stopReason }));
}

// OpenAI-compatible SSE. A held response only ends when the observer releases it.
const gates = new Map();
export const requests = [];
export const mock = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const { messages, model } = JSON.parse(body);
  const history = messages.filter(m => m.role === 'user' || m.role === 'assistant')
    .map(m => typeof m.content === 'string' ? m.content : m.content.map(c => c.text).join(''));
  const label = history.at(-1);
  assert.equal(req.url, '/v1/chat/completions');
  assert.equal(model, 'echo');
  requests.push(history);
  record({ mock: history });
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({
    id: `chatcmpl-${label}`, object: 'chat.completion.chunk', created: 1, model,
    choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
  send({ role: 'assistant', content: `reply${label}` });
  const finish = () => {
    send({ content: 'Done' });
    send({}, 'stop');
    res.end('data: [DONE]\n\n');
  };
  if (['A1', 'B1', 'One', 'Two'].includes(label)) {
    gates.set(label, finish);
    res.on('close', () => gates.delete(label));
  } else finish();
});
export function release(label) {
  gates.get(label)();
}
mock.listen(0, '127.0.0.1');
await once(mock, 'listening');
const baseUrl = `http://127.0.0.1:${mock.address().port}/v1`;
export function configure() {
  mkdirSync(agent, { recursive: true });
  writeFileSync(join(agent, 'models.json'), JSON.stringify({ providers: { p0: {
    api: 'openai-completions', apiKey: 'dummy', baseUrl, models: [{ id: 'echo' }] } } }));
  writeFileSync(join(agent, 'settings.json'), JSON.stringify({ defaultProvider: 'p0', defaultModel: 'echo', retry: { enabled: false } }));
}
export const env = { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: temp, TMP: temp, TMPDIR: temp,
  HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, PI_CODING_AGENT_DIR: agent,
  P0_WEB: web, P0_BASE: baseUrl, PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1', PI_WEB_SKIP_VERSION_CHECK: '1',
  NEXT_TELEMETRY_DISABLED: '1', NODE_ENV: 'production', PI_WEB_HOSTNAME: '127.0.0.1' };

export function child(script, mode, options = {}) {
  const proc = fork(new URL(script, import.meta.url), [mode], { env, cwd, execArgv: [], ...options });
  const exit = once(proc, 'exit');
  const events = [];
  proc.on('message', event => { events.push(event); record({ pid: proc.pid, ...event }); });
  async function next() {
    const wait = Promise.withResolvers();
    const receive = m => { if (m.phase) wait.resolve(m); };
    const end = code => wait.reject(Error(`${mode} exited (${code}) before checkpoint`));
    proc.on('message', receive);
    proc.on('exit', end);
    try { return await wait.promise; }
    finally { proc.off('message', receive); proc.off('exit', end); }
  }
  async function finish() {
    if (proc.connected) proc.send('finish');
    const [code, signal] = await exit;
    record({ mode, pid: proc.pid, code, signal });
    assert.equal(code, 0);
  }
  return { proc, events, next, finish, advance() { proc.send('advance'); return next(); } };
}
