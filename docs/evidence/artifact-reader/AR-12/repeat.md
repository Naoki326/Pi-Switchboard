# AR-12 首封追问重发与重复回看

修复 `3f32aaa` 通过新增的 6 项浏览器用例。重发首封追问时收件人仍收到原选段。关闭阅览器再点同一引用，仍能读到原版末段。

## 复现

基线 `d5e4c4d` 含 `4ea8176`。复现提交 `6b5456a` 只增加测试和记录。使用临时服务、SQLite、lab 回环和真实 Chromium，在 1440×960、390×844、320×568 均复现两项缺陷。后两组用触控模拟。

- P1：选末段发送首封追问，lab 首次返回 400。原信有末段锚点，重发请求却没有 `anchor`。桌面复查 SQLite，重发信的 `replyTo` 和 `anchor` 都为空。两次模拟收件分别含末段和开头。
- P2：侧栏点击“回到所读片段”能定位末段。关闭阅览器，手机先点“回到原话题”，再点同一链接。三组都在第二次等待末段可见时超时。

## 修复与专项复验

- `web/mail.tsx` 在重发追问时直接发送失败信的 `anchor`。不把失败信当父信，也不借用私聊 `context`。新测试核对请求、重新读取的两封信和 lab 实收内容，确认没有把开头当作选段。
- `web/app.tsx` 在点击当前引用时重新读取路由，不增加浏览历史。`web/board.tsx` 保留按信件编号切换的逻辑。`web/Artifact.tsx` 按本次导航定位，不因信箱轮询重开。复验第二次点击后的版本、目标块、正文，以及浏览器后退关闭和前进重开。

Node 26.15.1、Chrome for Testing 145.0.7632.6。基线与候选均先构建再跑新增文件。该文件只用两段脱敏作品。既有 `test/inquiry.browser.ts` 另读取已核对的 #8 历史双稿，样本见 [AR-12](README.md)。截图和原始日志只留本地 `.scratch/`。

复跑前设置 `CHROME` 和只读样本路径 `ARTIFACT_SAMPLES`。候选 `dist/app.js` 的 SHA-256 为 `ba8bd1d0f31d2b1645467b1d76a2630f2ad135f4ba5db30d8706821c03926ea5`。

```sh
mkdir -p .scratch/tmp
export TMPDIR="$PWD/.scratch/tmp" CHROME ARTIFACT_SAMPLES
npm run build
node --test test/inquiry-repeat.browser.ts
npm run check
node --test --test-concurrency=2 test/inquiry-thread.test.ts test/inquiry.test.ts test/mail-context.test.ts
node --test --test-concurrency=2 test/inquiry-repeat.browser.ts test/inquiry.browser.ts test/mail-source.browser.ts test/mail-studio.browser.ts
```

`npm run build`、`npm run check` 成功。单元测试 9/9。四个浏览器文件共 41/41，含新增 6 项、历史双稿分支追问、旧版选区私聊、草稿和阅读位置、私聊摘录后定位折叠区中的原帖。新增浏览器文件独立运行结果如下。

```text
6b5456a
ℹ pass 0
ℹ fail 6
3f32aaa
ℹ pass 6
ℹ fail 0
```

本次只做专项复验。未跑 B6 性能、实机或完整验收，交互待用户复看。
