import assert from 'node:assert/strict';
import { child, configure, mock, record, release, requests, root, transcript, versions } from './lab.mjs';

record({ versions, root });
configure();
const sdk = child('./sdk.mjs', 'parallel');
try {
  const { files: [a, b] } = await sdk.next();
  release('B1');
  await sdk.finish();
  for (const [letter, { id, file }] of [['A', a], ['B', b]]) {
    const events = sdk.events.filter(e => e.sessionId === id);
    assert(events.every(e => e.agentId === 'Architect' && e.runId.startsWith(letter)));
    assert.deepEqual(events.filter(e => e.stop).map(e => e.stop),
      letter === 'A' ? ['aborted', 'stop'] : ['stop', 'stop', 'stop']);
    const messages = transcript(file);
    record({ id, messages });
    assert.deepEqual(messages.filter(m => m.role === 'user').map(m => m.text),
      letter === 'A' ? ['A1', 'A2'] : ['B1', 'Bplus', 'B2']);
    assert.equal(messages.at(-1).text, `reply${letter}2Done`);
    assert(messages.every(m => !m.text.includes(letter === 'A' ? 'B' : 'A')));
    const restored = requests.find(r => r.at(-1) === `${letter}2`);
    assert.equal(restored[0], `${letter}1`);
    if (letter === 'B') assert(restored.includes('replyBplusDone'));
    else {
      assert(messages.some(m => m.text === 'replyA1' && m.stop === 'aborted'));
      assert.deepEqual(restored, ['A1', 'A2']);
    }
  }
  record({ result: 'parallel passed' });
} finally {
  if (sdk.proc.connected) sdk.proc.disconnect();
  mock.close();
  mock.closeAllConnections();
}
