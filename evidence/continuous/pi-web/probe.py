"""Run with python3 -I -B probe.py. No external Python dependencies."""
import json
import os
import shutil
import signal
import socket
import subprocess
import tempfile
import threading
import time
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, build_opener, ProxyHandler

PACKAGE = Path('/opt/homebrew/lib/node_modules/@agegr/pi-web')
HOST = '127.0.0.1'
http = build_opener(ProxyHandler({}))
requests = []
first_delta = threading.Event()


class Model(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        self.connection.settimeout(10)
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        assert self.path == '/v1/chat/completions' and body['stream']
        requests.append(body)
        number = len(requests)
        print('model', number, body['model'], body.get('prompt_cache_key'),
              [m['role'] for m in body['messages']], flush=True)
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.end_headers()

        def chunk(delta, reason=None):
            data = dict(id=f'chatcmpl-{number}', object='chat.completion.chunk',
                        created=int(time.time()), model=body['model'],
                        choices=[dict(index=0, delta=delta, finish_reason=reason)])
            self.wfile.write(f'data: {json.dumps(data)}\n\n'.encode())
            self.wfile.flush()

        chunk({'role': 'assistant'})
        if number == 1:
            call = dict(index=0, id='call_read', type='function',
                        function=dict(name='read', arguments='{"path":"marker.txt"}'))
            chunk({'tool_calls': [call]})
            chunk({}, 'tool_calls')
        else:
            chunk({'content': 'part-'})
            if number == 2:
                assert first_delta.wait(5), 'SSE did not deliver first delta before completion'
            chunk({'content': str(number)})
            chunk({}, 'stop')
        self.wfile.write(b'data: [DONE]\n\n')


def api(base, path, data=None):
    req = Request(base + '/api/agent/' + path, headers={'Origin': base, 'Content-Type': 'application/json'},
                  data=json.dumps(data).encode() if data else None)
    try:
        return http.open(req, timeout=12)
    except HTTPError as error:
        raise RuntimeError(error.code, error.read()[:500]) from error


@contextmanager
def server(root):
    with socket.socket() as sock:
        sock.bind((HOST, 0))
        port = sock.getsockname()[1]
    base = f'http://{HOST}:{port}'
    env = dict(PATH='/opt/homebrew/bin:/usr/bin:/bin', HOME=str(root), TMPDIR=str(root / 'tmp'),
               PI_CODING_AGENT_DIR=str(root / 'agent'), PI_SKIP_VERSION_CHECK='1',
               NEXT_TELEMETRY_DISABLED='1', NODE_ENV='production')
    proc = subprocess.Popen(['/opt/homebrew/bin/node', 'bin/next-server.js', 'start', '-H', HOST, '-p', str(port)],
                            env=env, cwd=root / 'web', start_new_session=True)
    try:
        for _ in range(100):
            if proc.poll() is not None:
                raise RuntimeError('Next exited')
            try:
                with socket.create_connection((HOST, port), timeout=.2):
                    break
            except OSError:
                time.sleep(.1)
        else:
            raise TimeoutError('Next did not listen')
        yield base
    finally:
        if proc.poll() is None:
            os.killpg(proc.pid, signal.SIGTERM)
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid, signal.SIGKILL)
                proc.wait(timeout=2)


def create(base, cwd, model):
    with api(base, 'new', dict(type='ensure_session', cwd=str(cwd), provider='loop',
                               modelId=model, toolNames=['read'])) as response:
        result = json.load(response)
        print('new', result, flush=True)
        assert result['model'] == {'provider': 'loop', 'modelId': model}
        return result['sessionId']


def turn(base, sid, message):
    deltas = []
    events = []
    with api(base, sid + '/events?outputDeltas=1') as stream:
        assert stream.headers.get_content_type() == 'text/event-stream'
        for line in stream:
            if not line.startswith(b'data: '):
                continue
            event = json.loads(line[6:])
            kind = event['type']
            events.append(kind)
            if kind == 'connected':
                assert event['sessionId'] == sid
                with api(base, sid, dict(type='prompt', message=message)) as ack:
                    assert json.load(ack)['success']
            if kind == 'message_update':
                update = event['assistantMessageEvent']
                if update['type'] == 'text_delta':
                    deltas.append(update['delta'])
                    if message == 'one' and deltas == ['part-']:
                        first_delta.set()
            if kind == 'message_end' and event.get('message', {}).get('errorMessage'):
                raise RuntimeError(event['message']['errorMessage'])
            if kind == 'agent_end':
                break
    print(message, events, deltas, flush=True)
    assert events[-1] == 'agent_end' and ''.join(deltas) == f'part-{len(requests)}'
    if message == 'one':
        assert 'tool_execution_start' in events and 'tool_execution_end' in events


def run(root, port):
    for name in ('agent', 'tmp', 'work', 'web'):
        (root / name).mkdir()
    web = root / 'web'
    for name in ('bin', '.next', 'public'):
        shutil.copytree(PACKAGE / name, web / name)
    for name in ('package.json', 'next.config.ts'):
        shutil.copyfile(PACKAGE / name, web / name)
    (web / 'node_modules').symlink_to(PACKAGE / 'node_modules')
    print('pi-web', json.loads((web / 'package.json').read_text())['version'])
    cwd = root / 'work'
    (cwd / 'marker.txt').write_text('isolated-marker')
    models = [dict(id='keyed', compat=dict(promptCacheKeyMode='enabled')), dict(id='default')]
    provider = dict(api='openai-completions', baseUrl=f'http://{HOST}:{port}/v1', apiKey='fake-only', models=models)
    (root / 'agent/models.json').write_text(json.dumps(dict(providers=dict(loop=provider))))
    with server(root) as base:
        sid = create(base, cwd, 'keyed')
        turn(base, sid, 'one')
        turn(base, sid, 'two')
    with server(root) as base:
        with http.open(base + '/api/sessions/' + sid, timeout=12) as response:
            snapshot = json.load(response)
            assert snapshot['sessionId'] == sid
            messages = snapshot['context']['messages']
            print('tool result', messages[2])
            print('reopened roles', [m['role'] for m in messages])
            assert messages[1]['content'][0]['toolCallId'] == messages[2]['toolCallId'] == 'call_read'
            assert messages[2]['role'] == 'toolResult'
            assert messages[2]['content'][0]['text'] == 'isolated-marker'
        turn(base, sid, 'three')
        fresh = create(base, cwd, 'keyed')
        assert fresh != sid
        turn(base, fresh, 'fresh')
        other = create(base, cwd, 'default')
        assert other != sid
        turn(base, other, 'control')
    assert len(requests) == 6
    assert all(r.get('prompt_cache_key') == sid for r in requests[:4])
    assert requests[4]['prompt_cache_key'] == fresh
    assert 'prompt_cache_key' not in requests[5]
    for prev, curr in zip(requests[:3], requests[1:4]):
        assert curr['messages'][:len(prev['messages'])] == prev['messages']
    history = requests[3]['messages']
    assert [m['role'] for m in history] == ['system', 'user', 'assistant', 'tool', 'assistant', 'user', 'assistant', 'user']
    assert history[2]['tool_calls'][0]['id'] == history[3]['tool_call_id'] == 'call_read'
    assert 'isolated-marker' in str(history[3]['content'])
    print('cold history', history[1:])
    assert [m['content'][0]['text'] for m in history if m['role'] == 'user'] == ['one', 'two', 'three']
    assert [history[i]['content'] for i in (4, 6)] == ['part-2', 'part-3']
    for request in requests[4:]:
        assert [m['role'] for m in request['messages']] == ['system', 'user']
    print('PASS')


def deadline(*args):
    raise TimeoutError('probe deadline')


if __name__ == '__main__':
    signal.signal(signal.SIGALRM, deadline)
    signal.alarm(70)
    with tempfile.TemporaryDirectory(prefix='pi-web-probe-') as home, ThreadingHTTPServer((HOST, 0), Model) as model:
        threading.Thread(target=model.serve_forever, daemon=True).start()
        try:
            run(Path(home).resolve(), model.server_port)
        finally:
            model.shutdown()
