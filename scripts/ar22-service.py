"""Serial AR-22 replay. Run at the candidate HEAD, never in the primary checkout."""
import argparse
import hashlib
import json
import os
import re
from pathlib import Path
import shlex
import shutil
import signal
import subprocess as sp
import tarfile
import tempfile
import time

ROOT = Path.cwd().resolve()
REFS = {'current': '0ad9b40', 'ar01': 'adfcebe', 'pre15': '044eb6f',
        'pre19': '7caec0b', 'reader': '8488c46', 'head': 'HEAD'}
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--dry-run', action='store_true')
parser.add_argument('--only', action='append', help='exact probe name, e.g. B6-13; repeat to select several')
parser.add_argument('--samples', default=os.getenv('ARTIFACT_SAMPLES'))
for key in REFS:
    if key != 'head':
        parser.add_argument('--baseline-' + key, type=Path, dest=key)
args = parser.parse_args()


def git(*argv):
    return sp.check_output(['git', *argv], text=True, timeout=10).strip()


if ROOT != Path(git('rev-parse', '--show-toplevel')) or not (ROOT / '.git').is_file():
    parser.error('在候选的独立 git worktree 根目录运行，不在主树运行')
scratch = ROOT / '.scratch'
if scratch.is_symlink():
    parser.error('.scratch 不能是链接')

jobs = []


def probe(name, command, base=None, raw=None, *, extra=(), **env):
    jobs.append(dict(name=name, command=command, base=base, env=env, raw=raw,
                     dependencies=([base] if base else []) + list(extra), status='pending'))


probe('B1-02', 'node --test --test-timeout=100000 test/artifact-contract.test.ts',
      raw='02.json', ARTIFACT_B1='.scratch/02.json')
probe('B1-03', 'node test/artifact-contract-b1.ts', raw='03.json', ARTIFACT_LEGACY_B1='.scratch/03.json')
probe('B2-04', 'node test/artifact-assets-b2.ts')
for suffix in ['', ' --draft']:
    probe('B2-05' + ('-draft' if suffix else ''), 'node test/artifact-service-perf.ts ../current' + suffix,
          raw='service-*.jsonl', extra=('current',))
probe('B2-07', 'node test/artifact-author-b2.ts ../current', raw='author-*.jsonl', extra=('current',))
probe('B3-06', 'node docs/evidence/artifact-reader/AR-06/b3.mjs', 'current', 'b3.json', extra=('ar01',))
probe('B3-15', 'node --test test/artifact-catalog.browser.ts', 'pre15', 'b3.jsonl')
probe('B3-15-help', 'node --test --test-timeout=105000 test/artifact-help-bench.mjs', raw='help.jsonl', extra=('pre15',))
probe('B3-19', 'node --test test/artifact-onboarding-b3.mjs', 'pre19', 'onboarding.jsonl')
probe('B3-19-cli', 'node --test --test-timeout=240000 --test-name-pattern=B3: test/check-artifact-view.integration.ts', AR19_B3='1')
for width in ['1440', '390', '320']:
    probe('B6-12-' + width, 'node test/inquiry-perf.ts', 'reader', INQUIRY_WIDTH=width)
probe('B6-13', 'node test/feedback-perf.mjs', 'current', 'feedback.jsonl')
probe('B6-14', 'node --test test/artifact-accept-perf.ts', extra=('reader',), AR_BASE='../reader')

if args.only:
    unknown = set(args.only) - {job['name'] for job in jobs}
    if unknown:
        parser.error('未知探针: ' + ', '.join(sorted(unknown)))
    jobs = [job for job in jobs if job['name'] in args.only]
needed = {'head'} | {key for job in jobs for key in job['dependencies']}
sources = {key: getattr(args, key, None) for key in REFS if key in needed}
versions = {}
for key, source in sources.items():
    if source:
        source = sources[key] = source.resolve()
        if source == ROOT or not (source / 'test/fixture.ts').is_file():
            parser.error(f'{key}: 需要隔离基线源码目录')
        versions[key] = {'path': str(source), 'sha': git('-C', str(source), 'rev-parse', 'HEAD')
                         if (source / '.git').exists() else None}
    else:
        versions[key] = {'sha': git('rev-parse', '--verify', REFS[key] + '^{commit}')}

def check_main():
    # A checkout SHA alone cannot vouch for copied files or a plain export.
    versions['current']['product'] = git('rev-parse', '4ea8176^{commit}')
    source = sources['current']
    for ref, paths in [('4ea8176', ['src', 'web', 'package.json', 'tsconfig.json']),
                       ('0ad9b40', ['test/fixture.ts', 'test/artifact-baseline.ts',
                                    'test/artifact-fixture.ts', 'test/provider.ts'])]:
        expected = git('ls-tree', '-rz', ref, '--', *paths)
        if source is None:
            if expected != git('ls-tree', '-rz', versions['current']['sha'], '--', *paths):
                parser.error(f'current 与 {ref} 不一致')
            continue
        for entry in expected.rstrip('\0').split('\0'):
            info, name = entry.split('\t', 1)
            path = source / name
            if not path.is_file() or path.resolve() != path:
                parser.error(f'current 缺少独立文件 {name}')
            data = path.read_bytes()
            if hashlib.sha1(f'blob {len(data)}\0'.encode() + data).hexdigest() != info.split()[-1]:
                parser.error(f'current 的 {name} 与 {ref} 不一致')


if 'current' in needed:
    check_main()
for key, source in sources.items():
    paths = ['package.json', 'tsconfig.json', 'web/app.tsx', 'src/server.ts', 'test/fixture.ts']
    if key in ('pre15', 'pre19'):
        paths.append('src/artifacts/tools.ts')
    if key == 'head':
        for job in jobs:
            argv = shlex.split(job['command'])
            paths.append(argv[-1 if '--test' in argv else 1])
    found = git('ls-tree', '--name-only', versions[key]['sha'], '--', *paths).splitlines() if not source else None
    for path in paths:
        if not ((source / path).is_file() if source else path in found):
            parser.error(f'{key}: 缺少 {path}')

if args.dry_run:
    for job in jobs:
        job['status'] = 'planned'
    print(json.dumps({'sources': versions, 'build': 'npm run build per copy', 'jobs': jobs}, indent=2))
    raise SystemExit

needs_samples = any(j['name'].startswith(('B1-02', 'B2-05', 'B3-06')) for j in jobs)
if needs_samples and (not args.samples or not Path(args.samples).is_file()):
    parser.error('需要 ARTIFACT_SAMPLES')
needs_browser = any(j['name'].startswith(('B3-06', 'B6-')) or j['name'] in ('B3-15', 'B3-19-cli') for j in jobs)
if needs_browser and not os.access(os.getenv('CHROME', ''), os.X_OK):
    parser.error('需要可执行的 CHROME')
if not (ROOT / 'node_modules/.bin/esbuild').is_file():
    parser.error('需要已安装的只读 node_modules')
scratch.mkdir(exist_ok=True)
run = Path(tempfile.mkdtemp(dir=scratch, prefix='ar22-'))
print(run, flush=True)
sp.run(['git', 'init', '-q', '--template=', str(run)], check=True, timeout=10)
head = run / 'head'
work = head / '.scratch'
env = dict(PATH=os.environ['PATH'], HOME=str(run), TMPDIR=str(run), TMP=str(run), TEMP=str(run),
           npm_config_offline='true', npm_config_cache=str(run / 'npm'), GIT_TERMINAL_PROMPT='0')
if needs_browser:
    env['CHROME'] = str(Path(os.environ['CHROME']).resolve())
manifest = dict(sources=versions, jobs=jobs, builds={}, chrome=env.get('CHROME'))
if needs_samples:
    samples = Path(args.samples).resolve()
    env['ARTIFACT_SAMPLES'] = str(samples)
    manifest['samplesSha256'] = hashlib.sha256(samples.read_bytes()).hexdigest()


def save():
    tmp = run / 'manifest.tmp'
    tmp.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + '\n')
    tmp.replace(run / 'manifest.json')


def stop_tree(proc):
    # Chromium starts a separate process group. Find it before its parent exits.
    groups = {proc.pid}
    if proc.poll() is None:
        try:
            rows = sp.check_output(['ps', '-axo', 'pid=,ppid=,pgid='], text=True, timeout=3)
            children = {}
            for row in rows.splitlines():
                pid, parent, group = map(int, row.split())
                children.setdefault(parent, []).append((pid, group))
            pending = [proc.pid]
            while pending:
                for pid, group in children.get(pending.pop(), []):
                    pending.append(pid)
                    if pid == group:
                        groups.add(group)
        except (OSError, sp.SubprocessError, ValueError):
            pass
    for group in groups:
        try:
            os.killpg(group, signal.SIGKILL)
        except ProcessLookupError:
            pass
    proc.wait(timeout=5)


def execute(item, cwd, seconds):
    log = run / (item['name'] + '.log')
    item.update(status='running', cwd=str(cwd), timeout=seconds, log=log.name, start=time.time(), load=os.getloadavg())
    save()
    print(item['name'], item['command'], flush=True)
    with log.open('wb') as output:
        proc = sp.Popen(shlex.split(item['command']), cwd=cwd, env={**env, **item.get('env', {})},
                        start_new_session=True, stdout=output, stderr=sp.STDOUT, stdin=sp.DEVNULL)
        try:
            item['exit'] = proc.wait(timeout=seconds)
            item['status'] = 'completed' if proc.returncode == 0 else 'failed'
        except sp.TimeoutExpired:
            item['status'] = 'timeout'
        except KeyboardInterrupt:
            item['status'] = 'interrupted'
            raise
        finally:
            stop_tree(proc)
            item['end'] = time.time()
            save()


def interrupt(*_):
    raise KeyboardInterrupt


signal.signal(signal.SIGTERM, interrupt)
save()
for key, source in sources.items():
    dest = run / key
    dest.mkdir()
    parts = ['src', 'web', 'test', 'package.json', 'tsconfig.json']
    if key == 'head':
        parts += ['scripts', 'docs/evidence/artifact-reader/AR-06']
    if source:
        for part in parts:
            path = source / part
            if path.is_dir():
                shutil.copytree(path, dest / part)
            elif path.exists():
                shutil.copyfile(path, dest / part)
    else:
        with tempfile.TemporaryFile(dir=run) as archive:
            sp.run(['git', 'archive', versions[key]['sha'], *parts], stdout=archive, timeout=60, check=True)
            archive.seek(0)
            with tarfile.open(fileobj=archive) as tar:
                tar.extractall(dest, filter='data')
    (dest / '.scratch').mkdir()
    (dest / 'node_modules').symlink_to(ROOT / 'node_modules')
    build = manifest['builds'][key] = dict(name='build-' + key, command='npm run build')
    execute(build, dest, 120)
    if build['status'] != 'completed':
        raise SystemExit('构建失败，未运行探针：' + key)
    build['appSha256'] = hashlib.sha256((dest / 'dist/app.js').read_bytes()).hexdigest()

for alias, key in [('pre', 'pre15'), ('ar01', 'ar01')]:
    if key in needed:
        (work / alias).symlink_to(run / key)
for job in jobs:
    if job['base']:
        link = work / 'base'
        link.unlink(missing_ok=True)
        link.symlink_to(run / job['base'])
    before = set(work.iterdir())
    execute(job, head, 1200)
    if job['raw']:
        files = [p for p in work.glob(job['raw']) if p not in before and p.stat().st_size]
        job['files'] = [str(p.relative_to(run)) for p in files]
        if not files and job['status'] == 'completed':
            job['status'] = 'missing-output'
    else:
        # These probes only emit measurements on stdout (sometimes via node:test).
        marker, expected = {
            'B2-04': (r'"coldP95":', 5),
            'B3-19-cli': (r'\bB3 [1-5] \d+ ', 100),
            'B6-14': (r'B6ROW \{', 40),
        }.get(job['name'], (r'"times":\[', 20))
        job['rows'] = len(re.findall(marker, (run / job['log']).read_text(errors='replace')))
        if job['rows'] != expected and job['status'] == 'completed':
            job['status'] = 'incomplete'
    save()
    print(job['name'], job['status'], flush=True)
if any(j['status'] != 'completed' for j in jobs):
    raise SystemExit(1)
