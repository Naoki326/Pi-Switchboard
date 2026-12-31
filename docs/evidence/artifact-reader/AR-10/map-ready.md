# 首次展开与内嵌图手势

基准 `e031e7c`，Node 26.15.1，项目 Playwright 临时组件页。`npm run build` 后运行 `node test/view-surface-b5.ts --smoke 390`，首个 map 报 `page.evaluate: Error: target timeout`。首次布局使用零尺寸，按钮已能命中。首次尺寸通知才调用 `reset()`，覆盖展开。

`node --test test/mindmap.browser.ts` 在基准上两项失败，见测试提交 `17466b5`。首次命中即展开后找不到子节点 C。390 宽触控模拟下，空白处横滑与双指缩放有效，但纵滑没有滚动下文。单改 `touch-action` 后正文能滚，导图也在 `pointercancel` 前跟着挪动，图内位置断言仍失败。

## 修复与复验

`bbfa9df` 在首次绘制前量取画布，零尺寸内嵌图不可操作，相同尺寸通知不重复调整视图。内嵌图空白处单指纵滑由浏览器滚动正文，横滑、拖动节点和双指仍交给导图。全屏手势不变。

```sh
npm run check
node --test test/mindmap.test.ts test/view-surface.test.ts
npm run build
node --test test/mindmap.browser.ts
node --test test/artifact-map.browser.ts
```

- Chromium 145.0.7632.6。类型检查、构建、8 项单元、2 项手势和首次命中回归通过。另用临时组件页核对中心主题纵拖、空白处双指平移及非对称缩放，正文没有跟着滚动。
- 使用已校验的 #5 样本与临时服务，1440、390、320、1360、844 宽均通过。覆盖正文与导图往返、旋转保留选中和缩放、拖动分支、引用返回、复制、全屏与焦点。截图仅在本地 `.scratch/map/`。`dist/app.js` SHA-256 为 `dba2714d26ca4f1d3ac846c5aee80fdad3e5230523668ca257c9f688c1d0b896`。
- [四宽串行 smoke 与原始记录](../AR-17/map-ready.md) 未改探针。仅验证功能。大树性能、真机、回退和用户双端复看仍待完成。
