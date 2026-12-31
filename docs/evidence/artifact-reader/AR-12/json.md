# AR-12 旧 JSON 容器选段

基线 `d5e4c4d`。在临时服务和 Chromium 用 `npm run build`、`CHROME="$CHROME" node --test test/json-anchor.browser.ts` 复现。桌面点击对象和手机触控模拟点选数组后，HTTP 请求、信件或意见记录都有原版的 `sectionId` 和 `blockId`。追问也能回到同一块。两次模拟收件断言均失败，追问 `actual: '对象'`，意见 `actual: '数组'`。`resolveAnchor` 仅在没有块 ID 时展开子项，有块 ID 则截取了界面标签。
