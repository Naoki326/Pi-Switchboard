# AR-06 历史报告的图片清单

`dc5be0c5436c6e21db2224b5b8b83a80d5c52772` 通过本次有界复验。历史清单缺失、树不匹配、文件列表无效、已证实漏列图片或应读的图片缺失时，HTML 下载在发出附件前返回 409。正常删图返回 200 且不带旧图。改名返回 200，只带新路径和本版字节。清单外的图片仍不可读。

## 红测与原因

在 `317141d` 的隔离服务上用 `ff1b644` 复现两类错误。已有 `runs.revision` 时，丢失 `revisions` 行、清单树不匹配、空文件列表都让导出返回 200，HTML 中没有应交付的图片。正常删除或重命名图片却返回 409。无修订和只改非图片的对照返回 200，清单另列不存在的图片时返回 409。

`reportImages` 用内连接和 `json_each` 取文件。清单不存在与有效清单里没有图片都会产生零行。`describeRevision` 用 `--no-renames` 记录起点树与交付树之间的差异，旧路径也在列表中。在交付树逐一读取这些旧路径必然失败。

`bd02945` 修复前两项，但只看删除记录无法识别部分清单。`464b12a` 在同一临时库里用两棵树对照。真正只改 README 时，导出成功且不含未改的图片。实际还新增图片却只列 README 时，修复前输出 `HTTP 200, 0 images`、`200 !== 409`。修复后下载返回 409，直接请求漏列的图片返回 404。

## 核对范围和成本

- 旧报告有修订才核对同一次执行的清单和树。无修订报告与封存作品不走历史差异检查。沿用原相对路径、扩展名和文件头检查，重复路径去重。
- 有起点和历史库时，每次导出执行一次 `git diff-tree -r --no-renames --name-status -z <base> <tree>`。按零字节分隔状态和路径，内存随变更路径总长度增长，不加载补丁或全树文件内容。只移除 Git 确认删除的路径。其余变更中的合法图片路径若未列出，只拒绝，不从差异补图。单图请求不执行差异检查。
- 清单里编造的路径、树中有路径但丢失 Git 对象都返回 409。历史库缺失且清单只列非图片时仍可导出。此时或旧清单没有 `base` 时，无法独立查出漏列，不能把读不到的已列图片推断为删除。已有历史库但树差异命令失败时拒绝导出。

## 验证记录

Darwin arm64，Node 26.15.1，Git 2.50.1，Chromium 145.0.7632.6。加载指定隔离环境后，在本工作树 `.scratch/` 下新建独立的临时 Git 仓库作 `TMPDIR`。原件只用于隔离核对，新增图片用脱敏替身。`dist/app.js` SHA-256 为 `c3505764a12385d619da7aafcc824f29e8ce1e4876cbe4ff8f4de9e1b790fa24`。

```sh
export TMPDIR=$(mktemp -d "$PWD/.scratch/manifest.XXXXXX")
git init --template= -q "$TMPDIR"
node --test --test-name-pattern='历史导出区分' test/artifact-download.integration.ts
npm run check
npm run build
node --test --test-concurrency=1 test/artifact-{download,export,read,assets}.integration.ts test/artifact-{assets,legacy,contract}.test.ts test/artifact-images.browser.ts
git diff --check
git diff 317141d | git apply --check --reverse
```

类型检查、构建和反向补丁检查成功，未实际回退。首轮 `--test-concurrency=2` 中离线浏览器等待下载事件超过 5 秒，42 项通过，1 项失败。单跑 `node --test test/artifact-export.integration.ts` 三项通过。最终串行 `tests 45`、`pass 45`、`fail 0`、`skipped 0`，包括离线逐件下载校验和两版图片浏览器回归。

按本次范围未跑 B3 大基准，无本次性能数据。未做真机复看、部署或推送，不代表 AR-06 全量验收。后续需在完整验收中复测并行下载稳定性和大变更清单的成本。
