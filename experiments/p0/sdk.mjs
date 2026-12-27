import assert from 'node:assert/strict';
import { once } from 'node:events';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { createAgentSession, DefaultResourceLoader, getAgentDir, ModelRuntime, SessionManager, SettingsManager } =
  await import(pathToFileURL(join(process.env.P0_WEB, 'node_modules/@earendil-works/pi-coding-agent/dist/index.js')));
const disconnected = () => process.exit(1);
process.on('disconnect', disconnected);
const cwd = process.cwd();
const agentDir = getAgentDir();
assert.equal(agentDir, process.env.PI_CODING_AGENT_DIR);
const modelRuntime = await ModelRuntime.create({ refreshOnCreate: false });
const model = modelRuntime.getModel('p0', 'echo');
assert.equal(model.baseUrl, process.env.P0_BASE);

async function open(manager) {
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    noContextFiles: true, systemPrompt: 'P0 isolated probe' });
  await resourceLoader.reload();
  const { session } = await createAgentSession({ cwd, agentDir, sessionManager: manager,
    modelRuntime, model, resourceLoader, settingsManager, noTools: 'all' });
  return session;
}

function start(session, runId) {
  const key = { agentId: 'Architect', sessionId: session.sessionId, runId };
  const first = Promise.withResolvers();
  const unsubscribe = session.subscribe(event => {
    const delta = event.assistantMessageEvent;
    if (event.type === 'message_update' && delta.type === 'text_delta') {
      process.send({ ...key, delta: delta.delta });
      first.resolve();
    }
    if (event.type === 'message_end' && event.message.role === 'assistant') {
      process.send({ ...key, stop: event.message.stopReason, error: event.message.errorMessage });
    }
  });
  const done = session.prompt(runId).finally(unsubscribe);
  return { done, get streaming() {
    return Promise.race([first.promise, done.then(() => { throw Error(`No delta: ${runId}`); })]);
  } };
}

async function checkpoint(phase, data = {}) {
  const next = once(process, 'message');
  process.send({ phase, ...data });
  await next;
}

const ref = session => ({ id: session.sessionId, file: session.sessionFile });
async function parallel() {
  const a = await open(SessionManager.create(cwd));
  const b = await open(SessionManager.create(cwd));
  const files = [ref(a), ref(b)];
  assert.notEqual(files[0].id, files[1].id);
  const x = start(a, 'A1'), y = start(b, 'B1');
  await Promise.all([x.streaming, y.streaming]);
  await b.followUp('Bplus');
  await a.abort();
  await x.done;
  assert.equal(b.isStreaming, true);
  await checkpoint('A-aborted-B-streaming', { files });
  await y.done;
  a.dispose();
  b.dispose();
  await Promise.all(files.map(async ({ id, file }, index) => {
    const session = await open(SessionManager.open(file));
    assert.equal(session.sessionId, id);
    await start(session, index ? 'B2' : 'A2').done;
    session.dispose();
  }));
}

async function interop() {
  const privateSession = await open(SessionManager.create(cwd, join(cwd, 'private')));
  await start(privateSession, 'Private').done;
  privateSession.dispose();
  const session = await open(SessionManager.create(cwd));
  await checkpoint('empty', { ...ref(session), privateRef: ref(privateSession) });
  for (const runId of ['One', 'Two']) {
    const run = start(session, runId);
    await run.streaming;
    await checkpoint(`${runId}-delta`);
    await run.done;
    await checkpoint(`${runId}-end`);
  }
  session.dispose();
}

try {
  if (process.argv[2] === 'parallel') await parallel();
  else await interop();
} finally {
  modelRuntime.dispose();
  process.off('disconnect', disconnected);
  process.disconnect();
}
