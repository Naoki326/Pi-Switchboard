# AR-08 纯文本长块按行回跳

`9815b73` 修复了纯文本长块的行定位。搜索和摘要在四个宽度都滚到并高亮目标起始行。定位时只给该行增加一个行内元素，原文前后按原始偏移切片，不重建换行符。未定位时仍直接渲染整段文本。

基线 `317141d` 在四宽均复现 P2。搜索命中第 405 行，作者摘要指向第 103 至 104 行，但两个入口都把正文滚到块首。`Part` 按 `data-source-line` 查找起始行，`Material` 为纯文本只输出一个段落，查找失败后回退到块。

## 复现

`npm run build` 后设置 `CHROME`，运行 `node --test test/artifact-line-text.browser.ts`。临时服务用隔离 SQLite 保存合成长块，含自动折行、空行、CRLF、CR、LF、制表符和表情。Playwright 从工作页打开阅览器。按目标原文字形的 `Range` 取坐标，用 `elementFromPoint` 检查实际命中，不把选中整块当成成功。

红测提交 `92b055a`。1440×960、390×844、320×568、1360×844 均得到 `actual: { searchHit: false, summaryHit: false }`。两个窄宽用触控模拟。

## 修复后验证

Node v26.15.1，Chrome for Testing 145.0.7632.6。沿用隔离环境 `env.sh` 的 `CHROME` 和只读 `ARTIFACT_SAMPLES`。`dist/app.js` SHA-256 为 `b06ffff609b924b19d83ab9722daad39a13d62efec26a40f8ac4c4c42609a40d`。

```sh
npm run check
npm run build
node --test test/artifact.test.ts test/artifact-summary.test.ts test/artifact-contract.test.ts
node --test --test-timeout=55000 test/artifact-line-text.browser.ts test/artifact-body.browser.ts test/artifact-summary.browser.ts
```

- 类型检查、构建成功。专项 26 项通过，0 失败。浏览器 7 项通过，0 失败，含四个宽度的子测试和既有跨页搜索、双窗摘要回归。
- 四宽均命中两处原文，高亮只覆盖目标行。定位前后 `textContent` 逐字相同，浏览器跨行复制到剪贴板的内容一致。保留选段状态，再点“选中此段”恢复块定位。长段内后代元素少于 10 个，阅览窗没有横溢。截图仅存本工作树 `.scratch/line-text/{1440,390,320,1360}.png`。
- 仅验证搜索和作者摘要。插件共用 `Body` 的行定位入口，未执行插件或作品。裸 CR 按源行计数，浏览器仍按原有 `pre-wrap` 规则显示。未做真机、回退演练或 B4/B5 冷热大基准，无性能数据，不据此判定完整 AR-08 通过。桌面和手机交互待用户复看。
