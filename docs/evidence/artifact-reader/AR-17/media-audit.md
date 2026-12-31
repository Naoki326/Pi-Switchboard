# AR-17 媒体专项复查

复现用例 `e27b6ba` 在基线上两项失败。修复 `03751fd962692df2edcdd807ad834950488f5654` 后，专项测试 12 项通过，无跳过。画布提供手动重试，隐藏对读窗不再保留图片。没有改声明协议、资源范围或选段逻辑。

## 基线复现

基线 `e031e7c15066df68c8c622327f9a989136d07f14`。`npm run build` 后用 `test/view-surface-page.ts` 启动临时回环服务，Chromium 145.0.7632.6，390×844 触控模拟。使用实际 `Surface`、对读样式和 `aa3caf94` 中已核对散列的大厅 PNG。

- 主窗图片首次返回 404。恢复同一路径的文件，再切到副窗、切回主窗，主窗仍只有“图片不可用”，没有重试入口，服务也未收到第二次请求。`ImageView` 的失败标志只在换源卸载后消失。没有证据表明 HTTP 缓存了错误。
- 手机只显示主窗时，隐藏的副窗也发起了请求并完成解码，`naturalWidth` 为 390。切到副窗再切回，隐藏窗仍挂着图片。对读用 `visibility: hidden` 保留位置，几何相交不等于可见。

`node --test test/view-surface-media.browser.ts` 在基线上报告 `0 !== 1` 和 `2 !== 1`，分别为重试按钮数和手机单窗图片数。

## 修复和回归

`Surface.tsx` 沿用完整资源地址作为图片组件的键。点击“重试加载图片”只清掉这张图的失败状态，仍用原地址，不调插件，不做定时重试。`resources.ts` 每个画布观察一次对读布局和窗口大小，结合原来的视区相交判断决定是否挂载图片。卸载时注销观察和监听。`surface.css` 只让放大按钮铺满图片区。

设置 `CHROME`、`ARTIFACT_SAMPLES`，并将 `ARTIFACT_ARCHIVE` 指向原型只读 `samples/archive.json`。未启用 `AR18_B7`。候选 `dist/app.js` SHA-256 为 `ced968032a0a811365abb1e3cc590513b9bdb17c3f3624aa90357a72876c5a35`。

```sh
npm run check
npm run build
node --test test/view-surface-media.browser.ts test/view-surface.browser.ts test/view-surface.test.ts test/view-lifecycle.test.ts
mkdir -p .scratch/AR-17/tmp
TMPDIR="$PWD/.scratch/AR-17/tmp" node --test test/view-lifecycle.browser.ts
git diff --check
```

- 类型检查、构建和差异检查通过。第一组 10 项通过。1440 宽同址首次缺失，点击后返回无法解码的 PNG，键盘重试后恢复。两次手动操作各产生一次原地址请求，保留交付路径、任务和摘要参数。第一格、第二格、第一格依次解码，按 PNG 原始宽度核对。缩放和重试没有产生选择事件，只有两次选格，顺序与主窗操作一致。
- 390 宽手机单窗仅一张图片，隐藏窗无资源计时记录。切副窗、转横屏、转回、切主窗后，复用同一资源 ID 的两版各自显示正确图片，隐藏窗图片元素卸载。另在 320 宽用 `node --input-type=module` 和同一组件服务拦截旧版地址返回 503。触控重试时暂扣响应，换到同键同资源 ID 的新版再放行。观测旧版总请求 2 次，新图宽 390，重试按钮 0，页面错误 0。
- 原画布用例在 1440、1360、390 和 320 宽验证真实参考图与大厅双图，含滚出卸载和返回解码。截图只在 `.scratch/AR-17/`。第二组临时服务浏览器测试 2 项通过，覆盖主副窗定位、故障回退、多投影重载与释放。

## 未验证项

本次按 B7 换格路径核对图片与选择，不跑 B5 或 B7 大基准，没有性能结论。未测显存回收、浏览器内部缓存释放或手机真机。桌面、手机和失败交互待用户复看。需要回退时撤销修复与专项测试提交，不改数据。未演练回退。
