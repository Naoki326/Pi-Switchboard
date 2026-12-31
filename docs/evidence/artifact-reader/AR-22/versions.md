# AR-22 历史版本、能力页与工作库专项

`4ea8176` 和 `2f60140` 都复现了旧候选报告的四项失败。三种宽度的历史版本测试在刷新后同时命中「当前推进」和「代码起点」。能力页移除扩展后，测试仍等旧文案「还没有扩展」，页面已改为「尚未安装扩展」。两处都是主干已有的测试问题，无需改产品。

- `test/versions.browser.ts` 用已核对地址的「查看原版」链接限定代码起点，仍检查「第 2 次执行的交付」、返回版本、只建档和失效版本拒绝建档。1280、390、320 宽均通过。
- `test/development.browser.ts` 精确匹配移除后的扩展空状态。后续 MCP 配置、发现和零模型请求断言均通过。
- `test/work-library.browser.ts` 在两个版本的 1440、390、320 宽均未复现失败，未改测试。

## 复验

macOS，Node v26.15.1，Chrome for Testing 145.0.7632.6。用 `git archive 4ea8176` 导出基线，在专属 `.scratch` 内解包并初始化空 Git 仓库。各轮分别使用独立且已 `git init` 的空 `TMPDIR`、只读依赖和临时 lab 服务。加载演练环境后执行：

```bash
export PATH="$AR/runtime/bin:$PATH" SWITCHBOARD_MAC_BROWSERS="$HOME/.local/share/pi-switchboard/browsers" CHROME
npm run build
node --test --test-reporter=tap --test-name-pattern='历史交付和项目|能力页：|跨项目工作列表' test/{versions,development,work-library}.browser.ts
```

修复前两版均为 `# pass 9`、`# fail 4`，含工作库父测试和子测试。在 `2f60140` 上仅修复上述两处测试后，同一命令得到 `# pass 13`、`# fail 0`、`# skipped 0`。`npm run check` 通过。原始日志在本地 `.scratch/{base,head,verify}.log`，截图在 `.scratch/screens/`。

本次只验证上述专项。未跑长性能或真机，交互待用户复看，不据此判定 AR-22 整体验收通过。
