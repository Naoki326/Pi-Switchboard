import assert from 'node:assert/strict';
import { cpSync, existsSync, readFileSync, renameSync, symlinkSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { agent, app, child, configure, cwd, entries, env, mock, record, release, requests, root, transcript, versions, web } from './lab.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.P0_PLAYWRIGHT || '../../../pi-web/node_modules/playwright');
const executablePath = process.env.P0_CHROME || join(process.env.LOCALAPPDATA,
  'ms-playwright/chromium_headless_shell-1232/chrome-headless-shell-win64/chrome-headless-shell.exe');
record({ versions, root, cwd, web });
for (const name of ['.next', 'public', 'package.json', 'next.config.ts']) {
  cpSync(join(web, name), join(app, name), { recursive: true });
}
symlinkSync(join(web, 'node_modules'), join(app, 'node_modules'), 'junction');
let server, origin, browser, page, id, file, sdk;
async function launch(mode) {
  const execArgv = ['--permission', '--allow-fs-read=*', '--allow-net', '--allow-worker', '--allow-addons',
    `--allow-fs-write=${env.TEMP}`, `--allow-fs-write=${join(app, '.next')}`];
  execArgv.push('--allow-child-process');
  // Node grants an existing directory recursively. Start the observer before mkdir.
  execArgv.push(`--allow-fs-write=${agent}`);
  if (mode === 'observer') for (const name of ['auth.json*', 'models-store.json*', 'pi-web-*', '.pi-web-*', 'trust.json*']) {
    execArgv.push(`--allow-fs-write=${join(agent, name)}`);
  }
  server = child('./web.mjs', mode, { cwd: app, execArgv });
  origin = (await server.next()).origin;
}
async function get(path) {
  const response = await fetch(origin + '/api/' + path);
  if (!response.ok && response.status !== 404) throw Error(`${path}: ${response.status} ${await response.text()}`);
  return { status: response.status, body: await response.json() };
}
async function inspect(phase, target = id, path = file) {
  const list = (await get('sessions')).body;
  const listed = rows => rows.sessions.some(row => row.id === target);
  const detail = await get(`sessions/${target}`);
  const state = (await get(`agent/${target}`)).body;
  const markers = JSON.stringify(detail.body.context ?? {}).match(/"(?:Private|One|Two|Three|reply\w+)"/g) ?? [];
  const sample = { phase, exists: existsSync(path), listed: listed(list),
    forceListed: listed((await get('sessions?force=1')).body), running: list.runningSessionIds.includes(target),
    runtime: state.running, streaming: state.state?.isStreaming, detail: detail.status, visible: [...new Set(markers.map(s => JSON.parse(s)))],
    disk: transcript(path).filter(m => m.role !== 'system') };
  record(sample);
  if (detail.status === 200) {
    assert.equal(detail.body.sessionId, target);
    assert.equal(detail.body.info.cwd, cwd);
    assert.equal(detail.body.filePath, path);
  }
  return sample;
}
async function view(phase) {
  const text = await page.locator('body').innerText();
  record({ phase, url: page.url(), text });
  assert.equal(new URL(page.url()).searchParams.get('session'), id);
  return text;
}
async function openPage(expected) {
  page = await browser.newPage();
  page.on('pageerror', e => console.error('page:', e.message));
  page.on('response', async res => {
    const url = new URL(res.url());
    if (url.pathname.startsWith('/api/') && (url.pathname.includes(id) || res.status() >= 400)) {
      const event = { method: res.request().method(), api: url.pathname + url.search, status: res.status() };
      if (url.pathname === `/api/sessions/${id}` && url.searchParams.has('force')) {
        event.rebuilt = !!(await res.json()).wrapperRebuilt;
      }
      record(event);
    }
  });
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.goto(`${origin}/?session=${id}`);
  await page.getByText(expected, { exact: true }).first().waitFor({ timeout: 12000 });
}

async function poll() {
  const response = await page.waitForResponse(`${origin}/api/agent/running`, { timeout: 12000 });
  const { runningSessionIds } = await response.json();
  record({ pollRunning: runningSessionIds.includes(id) });
}

try {
  await launch('observer');
  configure();
  browser = await chromium.launch({ executablePath, env });
  record({ chromium: browser.version() });
  sdk = child('./sdk.mjs', 'interop');
  const empty = await sdk.next();
  ({ id, file } = empty);
  const hidden = empty.privateRef;
  const privateResult = await inspect('private', hidden.id, hidden.file);
  assert(privateResult.exists && !privateResult.forceListed && privateResult.detail === 404);
  const blank = await inspect('empty');
  assert(!blank.exists && !blank.forceListed && blank.detail === 404);
  await sdk.advance();
  const first = await inspect('first stream');
  assert(first.exists && first.forceListed && first.detail === 200);
  assert.deepEqual(first.disk.map(m => m.text), ['One']);
  release('One');
  await sdk.advance();
  assert((await inspect('first complete')).forceListed);
  await openPage('replyOneDone');
  await poll();
  await view('already open');
  await sdk.advance();
  await poll();
  const second = await inspect('second stream');
  assert(second.runtime && !second.streaming && !second.running);
  assert.equal(second.disk.at(-1).text, 'Two');
  assert(!(await view('open during stream')).includes('Two'));
  await page.reload();
  await page.getByText('replyOneDone', { exact: true }).first().waitFor();
  await poll();
  const refreshed = await view('reload during stream');
  assert(refreshed.includes('Two') && !refreshed.includes('replyTwo'));
  release('Two');
  await sdk.advance();
  await poll();
  const ended = await inspect('second complete');
  assert.equal(ended.disk.at(-1).text, 'replyTwoDone');
  assert(!(await view('open after completion')).includes('replyTwo'));
  await page.reload();
  await page.getByText('replyTwoDone', { exact: true }).first().waitFor({ timeout: 10000 });
  await view('reload after completion');
  await sdk.finish();
  await page.close();
  await server.finish();
  const history = readFileSync(file, 'utf8');
  const published = join(dirname(file), basename(hidden.file));
  renameSync(hidden.file, published);
  record({ published, oldPathExists: existsSync(hidden.file) });
  await launch('writer');
  const moved = await inspect('published', hidden.id, published);
  assert(moved.forceListed && moved.detail === 200);
  await openPage('replyTwoDone');
  assert((await view('cold link')).includes('replyOneDone'));
  await poll();
  await inspect('before handoff');
  const result = await fetch(`${origin}/api/agent/${id}`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ type: 'prompt', message: 'Three' }) });
  const accepted = await result.json();
  record({ accepted });
  assert(accepted.success);
  await page.getByText('replyThreeDone', { exact: true }).first().waitFor({ timeout: 12000 });
  await view('pi-web reply');
  await inspect('after handoff');
  assert(readFileSync(file, 'utf8').startsWith(history));
  assert.equal(entries(file)[0].id, id);
  const previous = ['One', 'replyOneDone', 'Two', 'replyTwoDone', 'Three'];
  assert.deepEqual(requests, [['Private'], ['One'], previous.slice(0, 3), previous]);
  assert.deepEqual(transcript(file).filter(m => m.role !== 'system').map(m => m.text), [...previous, 'replyThreeDone']);
  record({ result: 'interop passed', url: page.url() });
  if (process.argv.includes('--inspect')) {
    const deadline = Date.now() + 90000;
    while (!existsSync(join(root, 'finish')) && Date.now() < deadline) await delay(250);
  }
} catch (error) {
  if (page && !page.isClosed()) console.error(await page.locator('body').innerText());
  throw error;
} finally {
  await browser?.close();
  if (server?.proc.connected) await server.finish();
  if (sdk?.proc.connected) sdk.proc.disconnect();
  mock.close();
  mock.closeAllConnections();
  unlinkSync(join(app, 'node_modules'));
}
