# AR-19 离线投影与资源复验

`25a4dc1` 修复了 `d4a89f3` 的两项问题。离线 CLI 逐项报告适配结果，部分匹配退出 1。资源预览使用核对过的字节，两份指定样本的四个窗口都解码了图片。交互待用户复看。按此次范围不跑 B3 长基准，不代表 AR-19 整体验收。

## 复现和修复

`b628f71` 在基准代码上加入命令行复现。两个投影只匹配一个时，原命令只检查筛选后剩下的窗口，实际退出 0，断言为 `0 !== 1`。原命令不接受本地样本封装，纯图片用例实际退出 1，断言为 `1 !== 0`。指定两份真实输入也都在 `compatibility` 阶段退出 1。原宿主页将所有媒体节点判为 `resource`，路由也没有可供 `dataRef` 读取的字节。

修复后，混合样例保留第一个投影的四窗结果，第二项给出 `accepts` 提示。指定 ID 和自动选择均退出 1。两项都匹配时获得八个窗口结果。合成 JSON 资源提供图片 ID，纯图片树每窗解码一张。篡改同长度字节、错误 JSON、PNG 校验码损坏、绝对路径、越界、链接、忽略文件、凭据、缺项和多余项均在启动预览前失败。

`paths` 只在 CLI 进程内使用。命令复用交付的文件选择、长度、散列与媒体校验。离线宿主只响应已核对 PNG 的图像请求和当前投影数据的读取请求。入口模块仍由索引、清单和内容散列绑定，只在既有隔离环境中计算。未执行作品源码，未启动服务或部署。

## 复验

在宿主工作树设置 `CHROME` 和本地工作树父目录 `W`。复现失败时使用前两条构建和测试命令，修复后再跑全部命令。真实样本回执只取退出码、匹配状态、窗口和解码数，不保存原件。

```sh
unset ARTIFACT_SAMPLES ARTIFACT_B1 ARTIFACT_BROWSER AR19_B3
npm run build
CHROME="$CHROME" node --test --test-name-pattern='partial compatibility|image-only' test/check-artifact-view.integration.ts
npm run check
node_modules/.bin/tsc --noEmit --target ESNext --module NodeNext --strict --allowImportingTsExtensions --erasableSyntaxOnly --skipLibCheck --jsx react-jsx --types node scripts/check-artifact-view.ts scripts/preview-artifact-view.ts scripts/artifact-view-page.tsx web/views/quickjs.d.ts src/pi-codex-image-gen.d.ts
CHROME="$CHROME" node --test --test-timeout=80000 test/check-artifact-view.integration.ts test/artifact-assets.test.ts test/artifact-view-help.test.ts test/view-lifecycle.test.ts test/view-isolation.test.ts test/view-surface.test.ts test/artifact-contract.test.ts
```

构建、项目和脚本类型检查通过。最终限定范围的测试 27 项通过，0 项失败。此前一次契约测试继承了 `ARTIFACT_SAMPLES`，额外只读了历史交付样本和 Git 源码，超出指定两份样本的范围。该测试只打印摘要及计数，未执行源码。已清除变量重跑，不将额外用例计入结果。

真实复验由 `spawnSync` 运行并在内存中筛选 stdout。两个样本各含一个投影，均无 `issue`，均退出 0。两者均用正文块 `dataRef`，资源型 JSON 由合成用例验证。

```sh
CHROME="$CHROME" node --input-type=module - "$W/20/.scratch/n1-new.json" "$W/21/.scratch/s.json" <<'NODE'
import { dirname } from 'node:path'
import { spawnSync } from 'node:child_process'
for (const file of process.argv.slice(2)) {
  const root = dirname(dirname(file))
  const result = spawnSync(process.execPath, ['scripts/check-artifact-view.ts', root, file], { encoding: 'utf8', timeout: 33000 })
  const report = JSON.parse(result.stdout || '{}')
  console.log(result.status, report.matches?.map(m => !!m.issue), report.previews?.map(p => [p.width, p.error, p.decodedImages]))
  if (result.status !== 0 || !report.ok || report.previews.length !== 4 || report.previews.some(p => !p.decodedImages)) process.exitCode = 1
}
NODE
```

| 样本 | 390 宽 | 1440 宽 | 320 宽 | 1360 宽 |
| --- | ---: | ---: | ---: | ---: |
| N1 首屏解码张数 | 1 | 1 | 1 | 1 |
| S 首屏解码张数 | 2 | 2 | 1 | 2 |

本次仅验证初次挂载和尺寸更新后的首屏。未逐张滚动查看、实机操作或核对语义完整性。下一步按[操作说明](../../../agents/artifact-views.md#在宿主开发仓库离线预览)复看交互。
