# #80 · 原生 Linux：未验证

**六项 AC 均未在原生 Linux 上执行。** 本次环境只有 Windows + WSL 2 Ubuntu。#80 和 #63 已按要求关闭，不代表 #62 的原生 Linux 验收已通过。以下是独立复跑步骤，不是通过记录。不能引用 #79 的截图、#76 的 JSON 或文末的兼容性结果填表。

| AC | 在原生机上必须交回的证据 | 状态 |
|---|---|---|
| 1 工作台开发 | 回环模型、真实编辑、断网构建及浏览器断言；打开本轮交付截图，记录可辨认的中文及对应 Run | 未验证 |
| 2 分工与交付 | 并行 Run、开发树、复核实验、负责人接续树、私有提交及父树、文件差异和截图相互对应 | 未验证 |
| 3 重启与验收 | 重启前后工作台、旧版与新版、补充来源及验收对象；原项目、暂存区、引用和发布记录对照 | 未验证 |
| 4 独立报告 | 同一提交和环境下的完整日志、截图、回收结果、卷原始数据及逐项结论 | 未验证 |
| 5 共用行为 | 内核、实际卷、Bubblewrap、实际挂载；同源修改、隔离、取消、异常退出及回收 | 未验证 |
| 6 存储对照 | 本机全量与 OverlayFS 分阶段卷读数、资源份数、历史、构建和关闭后余量 | 未验证 |

## 准备专用环境

在真实原生 Linux 主机上核实启动来源，不用 WSL、容器或远程代跑。建议使用与准备脚本匹配的 Ubuntu 26.04 x86_64、普通测试用户。以下在同一个 Bash 会话、**专用、干净、含 #79 完整流程的本地 Git 检出**中运行，仓库和证据目录均在 `/var/tmp` 外，证据目录也在仓库外。不要复用正式数据、已有截图或其他测试的临时目录。

- 宿主需要 Linux Node ≥25.9、npm、Git、Bash、GNU coreutils、util-linux、`/usr/bin/bwrap`（支持 OverlayFS、`--disable-userns`、`--as-pid-1`），可创建用户、挂载、PID、网络命名空间，能观察本次子进程的 `/proc`。准备可由 Playwright 启动的**宿主** Chrome/Chromium 和中文字体，提前将 `CHROME` 设为其可执行文件绝对路径。宿主浏览器只操作回环工作台。
- [Linux 直启](../../src/linux-runtime.ts)保留本机历史路径，直接启动进程；仅 Windows 分支使用 `wsl.exe`/`wslpath`。[项目命令](../../src/linux-workspace.ts)仍用 Bubblewrap。运行时固定在 `/var/lib/pi-switchboard`，浏览器在副本内是 `/runtime/browser/chrome`，不能把这个包装脚本当作宿主 `CHROME`。共享依赖按工作树 `package-lock.json` **实际字节**的 SHA-256 选择。
- 优先使用已备好的匹配环境。如需从零制备，仅在**全新专用测试机、已分配给测试用户的空运行时目录**上依次运行 `bash scripts/prepare-development.sh` 和 `bash scripts/prepare-browser.sh`。两者有原生 Linux x64 分支；需要联网取包、curl、OpenSSL、tar、Python 3、dpkg-deb、支持 `mv --exchange` 的 coreutils 和匹配的动态库。脚本会写固定目录，**不要在共享运行时上重跑**。以下复跑不改系统配置或全局运行时。缺少条件时记录阻塞，不绕开隔离。

```bash
set -euo pipefail
unset NODE_OPTIONS
export PATH="/var/lib/pi-switchboard/runtime/bin:$PATH"
E=$(mktemp -d "$HOME/overlay80.XXXXXXXX")
echo "本轮目录：$E"
export TMPDIR="$E/tmp"
mkdir "$TMPDIR" "$E/results"
R="$E/results"
{
  date -u; git rev-parse HEAD; git status --short; sha256sum package-lock.json
  uname -srmo; grep '^PRETTY_NAME=' /etc/os-release; id
  node -p '[process.platform,process.arch,process.version,process.execPath]'
  npm --version; git --version; /usr/bin/bwrap --version
  /usr/bin/bwrap --help | grep -E -- '--overlay|--disable-userns|--as-pid-1'
  for p in "$PWD" "$TMPDIR" /var/tmp /dev/shm /var/lib/pi-switchboard; do
    printf '%s: ' "$p"; findmnt -n -o TARGET,SOURCE,FSTYPE,OPTIONS -T "$p"
  done
  df -B1 /var/tmp "$TMPDIR"; df -i /var/tmp
} | tee "$R/environment.txt"
if grep -Eiq 'microsoft|wsl' /proc/sys/kernel/osrelease /proc/version; then
  echo 'WSL，不得计作原生 Linux' >&2; exit 1
fi
test "$(node -p process.platform)" = linux
test "$(findmnt -n -o FSTYPE -T /var/tmp)" = ext4
test "$(stat -c %d /var/tmp)" != "$(stat -c %d /dev/shm)"
test -w /var/tmp && test -w /dev/shm || exit 1
key=$(sha256sum package-lock.json | cut -d' ' -f1)
test -d "/var/lib/pi-switchboard/deps/$key/node_modules"
test -x /var/lib/pi-switchboard/runtime/browser/chrome
test -x "${CHROME:?请设置宿主 Chrome 的绝对路径}"
"$CHROME" --version | tee -a "$R/environment.txt"
npm ci --prefer-offline --no-audit --no-fund 2>&1 | tee "$R/install.log"
npm run build 2>&1 | tee "$R/build.log"
```

`/var/tmp` 承载基线、upper 和 work，后两者必须在同一可写文件系统，支持 OverlayFS 所需的目录项类型和扩展属性。**ext4 是本次对照脚本的条件**，不是所有工作区的产品限制。`/dev/shm` 必须另卷，供真实跨卷挂载失败用例使用。不能用 `/tmp` 的类型推断 `/var/tmp`；磁盘实验还要允许 `unshare` 私有挂载和 bind，预留原项目、私有历史、四份全量及额外空间。版本号和帮助输出不能证明可以挂载。

## AC 5：先实挂，再跑共用用例

下面通过 `openWorkspace` 检查实际 `/work`、网络命名空间和可写性。失败时保留错误，分清存储挂载失败与隔离启动失败，不改在宿主执行项目命令。

```bash
node --input-type=module 2>&1 <<'JS' | tee "$R/mount.log"
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readlinkSync, writeFileSync } from 'node:fs'
import { openWorkspace } from './src/development.ts'
const dir = process.env.TMPDIR + '/probe', project = dir + '/project'
mkdirSync(project, {recursive:true})
execFileSync('git', ['init', '-q', project])
writeFileSync(project + '/source', 'base')
const ws = await openWorkspace(dir + '/store', crypto.randomUUID(), project)
try {
  assert.equal(await ws.read('source'), 'base')
  const host = readlinkSync('/proc/self/ns/net')
  const {code, text} = await ws.command(`set -e
    readlink /proc/self/ns/net
    grep ' /work ' /proc/self/mountinfo
    test "$(stat -f -c %T .)" = overlayfs
    printf local > source`)
  console.log(host, text)
  assert.equal(code, 0)
  assert.notEqual(text.split('\n')[0], host)
  assert.match(text, / - overlay /)
  assert.equal(await ws.read('source'), 'local')
} finally { await ws.close() }
JS
node --test --test-reporter=tap --test-concurrency=1 \
  test/workspace-contract.test.ts test/workspace-cleanup.test.ts test/overlay-cleanup.test.ts \
  2>&1 | tee "$R/workspace.tap"
```

当前三份测试共 22 项，包含相邻副本实际路径读写和无对端 FIFO 回收。FIFO 用例需能从 `/proc/<pid>/wchan` 观察到 `wait_for_partner`。核对 [工作区契约](../../test/workspace-contract.test.ts)的三份同源内容及差异、删除/改名/二进制、原项目和索引、只读依赖、凭据/历史/回环服务隔离及启动失败不执行。[回收用例](../../test/overlay-cleanup.test.ts)要先确实观察到写入者和挂载，再看直接关闭、排队取消、超时、创建失败、命令异常及创建者崩溃后的进程和挂载归零、写入停止；同源另一份仍能保存，最后关闭才释放基线，历史可重开。仅 `ls /var/tmp` 或宿主 `findmnt` 为空不能证明私有挂载已释放。

## AC 1–4：回环工作台与独立证据

[工作台夹具](../../test/fixture.ts)用当前 Linux Node 启动真实 `src/server.ts` 和随机端口，[模型](../../test/provider.ts)只指向本地回环。无需 `npm start`、登录或付费模型。用全新检出保证 `.scratch/screens` 不含旧图。先核对 [完整流程](../../test/development.browser.ts)包含 #79 的并行、重启、历史补充及截图场景；只有早期单人开发用例的提交不够验收。

```bash
original() {
  git rev-parse HEAD; git show-ref; git ls-files --stage
  git status --porcelain=v1 -uall; git diff --binary HEAD
}
original > "$R/original.before"
node --test --test-reporter=tap --test-concurrency=1 \
  test/parallel-workspaces.test.ts test/development.test.ts \
  2>&1 | tee "$R/development.tap"
node --test --test-reporter=tap test/development.browser.ts 2>&1 | tee "$R/browser.tap"
original > "$R/original.after"
diff -u "$R/original.before" "$R/original.after"
cp -a .scratch/screens "$R/screens"
```

保留 TAP 中各工作台端口、目录与重启顺序。在关闭后的**本次夹具**中只读导出执行与验收对应关系，并从私有 Git 重新读取提交、差异和交付 PNG；不拿网页截图或模拟模型的回答代替交付树里的图片。

```bash
node --input-type=module - "$R" <<'JS' > "$R/runs.jsonl"
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { closeSync, existsSync, openSync, readdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
let commits = 0
for (const fixture of readdirSync(process.env.TMPDIR)) {
  const dir = process.env.TMPDIR + '/' + fixture
  if (!existsSync(dir + '/board.sqlite')) continue
  const db = new DatabaseSync(dir + '/board.sqlite', {readOnly:true})
  const all = sql => db.prepare(sql).all()
  console.log(JSON.stringify({fixture, accepted:all('SELECT taskId,cycle,runId,revision FROM acceptances'),
    releases:all('SELECT runId,revision,status FROM releases'),
    commands:all("SELECT runId,detail,exitCode FROM activity WHERE tool='bash' ORDER BY id")}))
  for (const run of all(`SELECT r.id,taskId,provider,model,access,status,parentRunId,sourceRunId,
      resumedFrom,revision,deliveryCommit,v.data FROM runs r LEFT JOIN revisions v ON r.id=v.runId ORDER BY startedAt`)) {
    const {data,...fields} = run, {root,base,tree,files} = JSON.parse(data || '{}')
    const record = {fixture,...fields,root,base,tree,files}
    if (run.deliveryCommit) {
      const repo = '--git-dir=' + dir + '/development/' + root
      const git = (...args) => execFileSync('git', [repo,...args])
      const save = (path,...args) => {
        const fd = openSync(path,'w')
        try { execFileSync('git',[repo,...args],{stdio:['ignore',fd,'inherit']}) }
        finally { closeSync(fd) }
      }
      const rev = ref => git('rev-parse', '--verify', ref).toString().trim()
      const sha = rev('refs/deliveries/' + run.id)
      assert.equal(sha, run.deliveryCommit)
      assert.equal(rev(sha + '^{tree}'), tree)
      assert.equal(tree, run.revision)
      record.parent = rev(sha + '^'); record.parentTree = rev(sha + '^1^{tree}')
      const prefix = process.argv[2] + '/' + run.id
      save(prefix + '.diff','diff','--binary','--no-renames',base,tree)
      for (const file of files.filter(f => /\.png$/i.test(f))) {
        if (git('ls-tree','-z',tree,'--',file).length)
          save(prefix + '-' + encodeURIComponent(file),'show',tree + ':' + file)
      }
      commits++
    }
    console.log(JSON.stringify(record))
  }
  db.close()
}
assert.ok(commits > 0)
JS
```

逐项核对并在 `$R` 另记结论：

1. 浏览器用例从工作台发起编辑，副本内构建成功、自动化页面断言通过；核对命令退出码（包括先失败再修复的步骤）。打开原尺寸交付 PNG 与工作台截图，记录具体中文、是否缺字及 Run，不以文件存在代替可读性。
2. 对照 `development.tap`、`browser.tap`、`runs.jsonl` 和 `<Run>.diff`：同一 Agent 的并行实验分别得到 `A/B/base`；开发者的树是负责人接续的依据，复核实验如 `probe.txt` 不在正式差异，私有提交及其父树匹配。不能用调查的修改替代开发交付。
3. 确认副本关闭后用同一数据目录重启；记录非最新交付、新版和补充的 Run、`sourceRunId`、父提交及实际文件。`development.test.ts` 的摘录应为 `chosen`，不是 `latest`，删除文件不复现。另核对网页流程验收的 `runId + revision` 正是所选成果，原项目对照无差异、没有发布记录；只重启或只通过 API 补充均不够。

## AC 6：本机另测卷占用

工作台和构建全结束后，选空闲的 ext4 卷，直接运行[同一采集器](storage.mjs)，不传参数。脚本在私有挂载命名空间中仅用本轮新目录覆盖 `/var/tmp`，不隔离卷计数器。保留失败轮，排除并发写入后整轮重测，不拼接。

```bash
node evidence/overlayfs/storage.mjs > "$R/storage-linux.json" 2> "$R/storage.err"
node evidence/overlayfs/check-storage.mjs "$R/storage-linux.json" 2>&1 | tee "$R/check.log"
echo 'check-storage exit=0' >> "$R/check.log"
node --input-type=module - "$R/storage-linux.json" <<'JS' | tee "$R/volume.txt"
import { readFileSync } from 'node:fs'
const s = JSON.parse(readFileSync(process.argv[2]))
console.log(s.environment, {tree:s.tree, asset:s.assetSha, bytes:s.assetBytes, gzip:s.gzipBytes,
  concurrency:s.concurrency, writeEach:s.pageBytes, build:s.buildBytes})
for (const name of ['preparation','full','overlay']) {
  const g = s[name]
  for (const k of name === 'preparation' ? ['before','seed','ready'] : ['before','one','many','edited','closed']) {
    const p = g[k]
    console.log(name,k,{available:p.available,delta:g.before.available-p.available,
      project:p.projectBytes,history:p.historyBytes,temp:p.tempBytes,assets:p.assets})
  }
}
console.log('discarded delta',s.empty.available-s.discarded.available)
JS
```

按[检查器](check-storage.mjs)复核：固定 128 MiB 难压缩资源，同一私有树，Git 独立全量检出与 OverlayFS 各从 1 份增到同时 4 份，每份改写 4 KiB。卷增量取各组起点减当期 `bavail × blockBytes`，不得扣掉首开的临时基线。核对资源哈希、inode、链接数和分配块：全量四份、OverlayFS 仍一份，卷读数也应支持这一点；改写后 OverlayFS 总增量必须更低。持久历史单列，测量中不构建（`buildBytes=0`），不与前面的网页构建混算。全关应无临时分配，说明保留的原项目、历史及未归属卷差，不能按逻辑大小或固定比例判定。改写大文件可能整文件 copy-up。

## AC 4：归档和清理

按表关联 `$R` 下的环境、各 TAP、Run/提交、PNG、差异及本机卷记录。检查退出码和 TAP 中的具体场景、失败、取消、跳过、TODO；无输出、缺图、漏场景或跳过不算通过。提交证据前检查路径和内容，勿发布原始数据库、会话或凭据。

测试正常退出会关闭工作台、服务、浏览器和工作区，磁盘脚本会清理自己的随机目录。保留证据后，仅清理自己本轮的夹具（包括相邻的 `-samples` 项目）。异常中断时先确认本轮进程已退出、挂载已释放；残留归属不明则保留并报告，不批量删除 `/var/tmp` 或卸载其他执行。不要删除共享运行时或正式历史。

```bash
printf '保留 %s；清理 %s\n' "$R" "$TMPDIR"
test "$TMPDIR" = "${E:?}/tmp"
rm -rf -- "$E/tmp"
test ! -e "$E/tmp"
unset TMPDIR
```

上述专用检出的 `node_modules`、`dist` 和 `.scratch/screens` 可随该检出一同回收；先确认 `$R` 已另存。失败时用开始打印的本轮目录定位日志，不覆盖旧轮次。

## 附：仅 WSL 2 的 Linux Node 直启兼容性检查（不计入上表）

提交 `31140a947c0a1bddab05f317349eba6b4346b959`。本机内核 `6.18.33.1-microsoft-standard-WSL2`，原生环境排除检查命中 WSL；Ubuntu x86_64、UID 0、Linux Node 25.9.0、Git 2.53.0、Bubblewrap 0.11.1。独立导出的源码和测试夹具在 `/mnt/c`（9p），临时层 `/var/tmp` 在 `/dev/sdd` ext4，`/dev/shm` 为 tmpfs。WSL 内直接使用 Linux Node、Linux Git 和已有运行时；回环测试在私有挂载命名空间只读挂入锁文件对应的 Linux `node_modules`。未改全局运行时。

- 该提交的三份工作区与回收测试：19/19，通过，0 跳过。
- `node --test --test-reporter=tap --test-concurrency=1 --test-name-pattern='并行三次分工|历史版本接续|工作台重启后' test/parallel-workspaces.test.ts test/development.test.ts`：仅所选 3/3 通过，0 跳过。未跑该文件其余用例、WSL 浏览器或磁盘对照。

这仅表明在 WSL 内走到了 `process.platform === 'linux'` 的直启路径，不能证明原生内核、普通用户的命名空间、浏览器或卷实测结果。
