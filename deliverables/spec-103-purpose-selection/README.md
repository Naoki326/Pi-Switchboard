# #121 分用途选版 · 隔离候选

`spec-103/stage5-121-candidate@b1494da`；产品代码与实测版本 `9b2bac6` 相同，后者之后只增强测试。未合入阶段五集成分支，未切换正式服务。

- [桌面选版](desktop-choices.png) / [手机选版](mobile-choices.png)：客户版保留先选的甲，迟到的乙仍可比较；内部版单独采用乙行。原表更正只让客户版待核，乙行缺原表映射时明确显示未知。
- 从两种用途继续时，浏览器分别打开记录中的文稿版本；两个入口都能返回所用原表。编辑后，[客户版副本](mobile-customer.png)只含「续 · 400 / 甲 · 300」，[内部版副本](mobile-internal.png)只含「续 · 400 / 乙 · 310」。原工程及采用决定不变，没有验收或上线动作。
- [真实离线成员回执](offline-member-receipts.json)：Gemma 先提交客户版乙的旧修订，宿主留下具名冲突；随后内部版乙行实际落账。该次执行最后未取得完整回答，不能算正式交付或完整执行成功。
- 同一用途和修订 100 个并发写入：1 个生效，99 个冲突；重启仍可对账。新报表用途选版至读回，预热后 30 次 p95 为 1.70 毫秒。已有 `child-review` 同口径回归 p95 为基线 2.27、候选 2.24 毫秒；这不是新报表选版的等价主干基线。

**按用户要求已[关闭 #121](https://github.com/Naoki326/Pi-Switchboard/issues/121#issuecomment-8305933807)，不视为原验收全部通过。** 隔离的升级中断测试保住旧信件及固定报表，重开两次没有新执行。合成库不是含实际选版、整体依据及 Git 引用关系的脱敏旧库。同一隔离工作台更正原行并改选报表后，旧整体依据仍按原交付读回；Git 指定交付、文件与内容的独立复核回归通过。浏览器历史验收的另一条旧测试在基线和候选均卡在 `nav b`，未作为通过证据。

本机可复跑：在候选 worktree 安装已锁定依赖，以 Node 26 执行 `npm run build && npm run check`，按本机 Chromium 路径设置 `CHROME`，`mkdir -p .scratch; export TMPDIR="$PWD/.scratch"`，然后执行：

```sh
node --test --test-timeout=32000 test/report-choice.browser.ts test/report-choice-concurrency.test.ts test/report-impact.integration.ts test/report-owner.integration.ts
```

性能、升级、实模工具及双轴评审留在本机 `/private/tmp/sb103-continue.eBlaYv/takeover/`，文件名以 `121-` 开头。实模原始记录在同目录 `offline8/purpose-live-c7jerR/`。
