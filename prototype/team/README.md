# 从公会大厅找到成员和工作

[交互原型](index.html)和[设计说明](design.md)由 Gemini 4 Carbon 制作。手机以[后续修订](mobile.md)为准。`shots/` 是原型，不是应用截图。[工程提交](https://github.com/Naoki326/Pi-Switchboard/commit/b6cb9ddc4204dcb92032048066bccee2afd1d925)只改团队、页面衔接、测试与说明，不改任务责任、调度和执行。

## 同一组工作，改造前后怎么走

[示例数据](baseline/fixture.mjs)里的白榆负责甲、持续参与乙、临时替星河调查丙，另有一封独立回信。桌面为 Chromium 1440×900，手机为 Chromium 触屏模拟 390×844，另测 320×568。旧版和新版使用同一份样本。以下是应用构建的隔离截图，不含真实用户内容。

| 操作 | 改造前 | 上线构建 |
| --- | --- | --- |
| 选人 | [桌面](baseline/before/1440/01-hall.png)和[手机](baseline/before/390/01-hall.png)的姓名随人物移动 | [桌面](baseline/shipped/1440/01-hall.png)并排名录，[手机](baseline/shipped/390/01-hall.png)在完整画卷下搜索，另见[最窄屏](baseline/shipped/320/01-hall.png) |
| 看白榆在做什么 | [原弹窗](baseline/before/1440/02-member.png)已有三条工作，不是新增责任规则 | [桌面](baseline/shipped/1440/02-member.png)和[手机](baseline/shipped/390/02-member.png)分开显示负责、参与和执行。丙仍由星河负责 |
| 看等待与回报 | [等候](baseline/before/390/10-wait.png)与[已回报](baseline/before/390/11-reported.png) | [星河在等白榆](baseline/shipped/390/10-wait.png)，[霜月已回报，待负责人核对](baseline/shipped/390/11-reported.png)，不是用户验收 |
| 读甲再返回 | [桌面](baseline/before/1440/04-return.png)和[手机](baseline/before/390/04-return.png)都要重新选人 | [读指定版本](baseline/shipped/390/03b-reader.png)，返回[桌面](baseline/shipped/1440/04-return.png)、[手机](baseline/shipped/390/04-return.png)或[窄屏](baseline/shipped/320/04-return.png)都保留白榆 |
| 咨询和历史 | 收起对话后重选成员，再经管理页找[过往调查](baseline/before/390/07-history.png) | [单独聊聊](baseline/shipped/390/05-chat.png)收起后[保留成员](baseline/shipped/390/06-close.png)，直接展开[过往记录](baseline/shipped/390/07-history.png)。[台账](baseline/shipped/390/07b-manage.png)保留编辑、预设和删除 |

每端分别查甲、乙、丙、关闭咨询和从历史或管理页后退。这五次操作后，旧版详情都已消失，新版五次都回到 `#agents/3`。不是把换页、点击次数和耗时混成一个指标。脚本还检查 Tab、Enter、结果正文、独立信件标记、页面宽度和请求。只允许模拟域名上的 GET。独立信件标记在信箱中可读，不在团队、名录、详情、台账或工作中出现。

记录含操作顺序、目标、焦点、可视文字和请求。旧版 [1440](baseline/before/1440/trace.json) · [390](baseline/before/390/trace.json)。上线构建 [1440](baseline/shipped/1440/trace.json) · [390](baseline/shipped/390/trace.json) · [320](baseline/shipped/320/trace.json)。另见[软件渲染下的动画和资源对照](perf/bench.md)与[合入 master 后的 Metal 复验](perf/metal.md)。两版均有长帧，空白页也有。

## 复跑和上线核验

在两个分别安装依赖并构建的检出目录上执行。用 `CHROME` 指定 Chromium，`PREVIEW_PATH` 可指定隔离站点前缀。第二行可换为工程提交，若宿主还有其他已上线变更，资源哈希会不同。

```sh
timeout 70 node baseline/run.mjs /path/to/f0edc09 before
timeout 70 node baseline/run.mjs /path/to/new replay
```

- 改造前专项 57/58，另两项管理通过。离线手机切换减弱动态时偶发仍有四人移动，原测试还读取旧的离线文件。现在从当前组件临时构建，并在步进前读取实际媒体偏好。新版同范围加新增测试共 64 + 2 项通过。包括 19 人检索、触摸和键盘、深浅色、预设、历史、工作返回、草稿、原话题及不唤醒模型。
- 宿主其他改动独立上线后，在其基线上仅应用本次补丁。对集成版本再跑类型检查、构建、实际入口前缀下三种宽度的隔离回放和交叉测试。23 项通过，1 项依赖额外外部审片样本的用例跳过。
- 宿主集成提交 `c33b0cd5637d01f4feba9c182c375e6a10139cef` 和公开工程提交的稳定补丁标识均为 `3adaa49b5048b5f02065534cf9860f4a49ba89da`。部署前核对空闲和私有备份。统一入口实际 `app.js` SHA-256 为 `f7041e2dcec0c264e8d66c1fae4a17e3952e41fa18f5a4a3a5fc0699fdc07607`，与 `shipped/` 回放及隔离构建一致。
- 统一入口的桌面与手机只读浏览器核验通过。名录、选人、刷新、关闭、管理、返回均正常，资源和 API 保留入口前缀，无写请求或页面错误。核对正式数据标识、配置和演练边界。未把生产截图、数据库、原始性能剖析或本机地址放入证据。
