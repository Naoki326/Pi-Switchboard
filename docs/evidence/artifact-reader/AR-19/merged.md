# AR-19 合流后的离线预览

`2885b81` 恢复离线预览。集成测试从 2 项通过、4 项失败变为 6 项全过。N1 和 S 从各四窗失败变为八窗全过。`0adc0a1` 将 `scripts` 纳入 `tsconfig.json`，沿用 `npm run check`，并加强部分匹配的断言。

## 复现与原因

在 `artifact/cli-runtime` 的 `d5e4c4d` 复现了 `4dbfb4e` 所报的四项失败。两版的离线入口和 `ProjectView` 相同。`npm run build` 后运行 `CHROME="$CHROME" node --test test/check-artifact-view.integration.ts`，6 项中 2 项通过，4 项失败。四个失败用例的 20 个窗口均报 `error: preview`，包括双投影的 8 个窗口。

`6e03d8c` 将覆盖锚点从 `ProjectView` 内部状态移到调用方。`ProjectView` 在打开隔离计算实例前通过 `setAnchors(spec.anchors)` 调用必填的 `coverage`。`25a4dc1` 的离线页没有传入这个回调，异常被归为 `preview`。原 `npm run check` 通过，但 `node_modules/.bin/tsc --listFilesOnly` 只列出两个由测试间接引用的 `.ts` 脚本。esbuild 通过字符串指定的 `scripts/artifact-view-page.tsx` 不在类型检查范围内。显式检查该入口报 `TS2741: Property 'coverage' is missing`。

## 修正与复测

在 `0adc0a1` 上，`npm run check` 直接报上述错误。运行下方集成测试时加 `--test-name-pattern='partial compatibility'`，原先通过的混合样例暴露 `actual: [ 'preview', 'preview', 'preview', 'preview' ]`。该命令因第二个投影不兼容而退出 1，不能只凭退出码和第一个投影的编号判断预览成功。

`2885b81` 只给离线页补上回调。CLI 已从所选投影生成覆盖报告，离线页没有阅览窗，也没有后续跨窗定位，因此不另存锚点。宿主交互、隔离计算、资源校验和项目包不变。挂载和尺寸更新都必须收到结果，首屏图片仍须成功解码。非法树、主动选择、超时和非法资源仍须按原判据失败。

本机 Node v22.22.2，Chrome for Testing 145.0.7632.6。下列命令在宿主工作树运行。类型检查和构建通过，文件列表含三个脚本。集成测试 `ℹ pass 6`、`ℹ fail 0`，另有 22 项相关单元测试通过。

```sh
unset ARTIFACT_SAMPLES AR19_B3
mkdir -p .scratch
export CHROME TMPDIR="$PWD/.scratch"
npm run check
node_modules/.bin/tsc --listFilesOnly | grep "^$PWD/scripts/"
npm run build
node --test test/check-artifact-view.integration.ts
node --test test/artifact-assets.test.ts test/artifact-view-help.test.ts test/view-lifecycle.test.ts test/view-isolation.test.ts test/view-surface.test.ts test/artifact-contract.test.ts
```

## 真实样本

用本机 `W` 定位只读项目副本。修复前两份样本均匹配一个投影，退出 1，八窗均报 `preview`。修复后两者均退出 0，核对选择、覆盖锚点、窗口和首屏解码数。下表与[上次复验](assets.md)一致。摘要为 SHA-256 前 12 位。

| 样本 | JSON 摘要 | 视图包入口摘要 | 390×844 | 1440×960 | 320×568 | 1360×960 |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| N1 | `abfe89c35b1c` | `dcf9ab8bdefc` | 1 | 1 | 1 | 1 |
| S | `22aea1a73ae6` | `d3500e56c691` | 2 | 2 | 1 | 2 |

复验命令只输出样本代号和计数。宿主 Playwright 离线拦截请求，视图包只交给宿主隔离环境，不执行作品源码。

```sh
node --input-type=module - "$W/20/.scratch/n1-new.json" "$W/21/.scratch/s.json" <<'NODE'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { dirname } from 'node:path'
const [n1, s] = process.argv.slice(2)
for (const [sample, file, id, counts] of [['N1', n1, 'director', [1,1,1,1]], ['S', s, 'software', [2,2,1,2]]]) {
  const result = spawnSync(process.execPath, ['scripts/check-artifact-view.ts', dirname(dirname(file)), file],
    { encoding: 'utf8', timeout: 35000 })
  assert.equal(result.status, 0)
  const r = JSON.parse(result.stdout)
  assert.equal(r.ok, true)
  assert.equal(r.stage, 'preview')
  assert.deepEqual(r.matches.map(m => [m.projection, m.selected, m.issue]), [[0, id, undefined]])
  assert.deepEqual(r.coverage.map(c => [c.projection, c.id]), [[0, id]])
  assert.ok(r.coverage[0].anchors.length > 0)
  assert.deepEqual(r.coverage[0].anchors, r.matches[0].anchors)
  assert.deepEqual(r.previews.map(p => [p.id, p.projection, p.width, p.error, p.decodedImages]),
    [390,1440,320,1360].map((w, i) => [id, 0, w, undefined, counts[i]]))
  console.log(sample, counts)
}
NODE
```

本次只验证合流回归和离线首屏。未跑 B3 大基准，未做真机交互或全量验收。交互仍待用户复看。
