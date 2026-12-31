# AR-04 旧图片回归（R3）

旧图片验证已恢复。原测试在文字出现后立即解码懒加载图片。此时 Chromium 尚未开始加载阅览器里的图片。只改了 [浏览器测试](../../../../test/artifact-images.browser.ts)，没有改产品、图片路由或交付文件范围。

## 原版对照

macOS，Node 26.15.1，Chromium 145.0.7632.6，390 × 844。每次用新浏览器、临时服务、SQLite 和两版 Git 快照。三版原测试的 Git 对象均为 `f5bbe66`，修复后为 `d916be5`。三版 `dist/app.js` 的 SHA-256 一致，均为 `408e6525ce7c0c84cf6b498c0b803b44401111a47671a698c1cd482e6e78846b`。

| 产品版本 | 原测试 | 只换测试后 |
|---|---|---|
| 主干 `744b888` | 第 69 行失败 | 通过 |
| [AR-04 原基准](README.md) `edd8cd1` | 第 69 行失败 | 通过 |
| 本分支基准 `0f6d700` | 第 69 行失败 | 单跑、与大厅集成合跑、再单跑三次均通过 |

原错误为 `locator.evaluateAll: EncodingError: The source image cannot be decoded.`。在 `0f6d700` 的临时测试副本记录图片事件和节点状态。先前的 HTTP 200 对应工作页已加载的图片。阅览器四个 `img` 在调用 `decode()` 时均位于视口下方，`currentSrc` 为空、`complete=false`、`naturalWidth=0`。报错后同一批节点仍连接在页面中，随后各自触发 `load`，宽度均为 32。只等正文图片加载后，展开文件变更又在原第 84 行复现同一错误。

两处现在都把实际图片滚进视口，最多等 5 秒让同一节点达到 `complete`，再调用 `decode()`。两版正文各四张图和文件变更图均核对原宽 32、48。保留放大与退出、缺图文字、响应类型、原字节比对、六种 404 和零外部请求断言。反例在临时副本中仅将变更图响应换为 HTTP 200、`image/png` 和原 PNG 的前 8 字节。`decodedWidth` 报 `elementHandle.evaluate: EncodingError: The source image cannot be decoded.`，未将加载结束当作解码成功。

## 复验

沿用 `CHROME`，设置 `TMPDIR="$PWD/.scratch"`。对照版用 `git archive <提交> src test package.json web` 解到各自的 `.scratch/<提交>`。各版先构建，运行原测试，再仅替换 `test/artifact-images.browser.ts` 重跑。

```sh
npm run build
shasum -a 256 dist/app.js
node --test --test-timeout=30000 test/artifact-images.browser.ts
```

`0f6d700` 加本次测试改动后还运行了以下命令。静态检查通过，单元测试 22 项、合跑 2 项均通过，无跳过。大厅集成验证了移走副本后十张原图的解码和字节一致性。

```sh
npm run check
node --test --test-timeout=30000 test/artifact.test.ts test/artifact-assets.test.ts test/versions.test.ts
node --test --test-timeout=30000 test/artifact-assets.integration.ts test/artifact-images.browser.ts
for i in 1 2 3; do node --test --test-timeout=20000 test/artifact-images.browser.ts || exit 1; done
```

本次只验证 R3 旧图片，不代表全部 R3 通过。未跑 B4，未测手机真机，未部署。交互仍待用户复看。
