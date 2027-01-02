# #122 剪辑样片与原件对照

这是隔离的剪辑测试材料，**还没有接入 Switchboard 播放器**。素材是本机生成的抽象图形，样片均无声。工程和实际渲染结果一并交回，可以逐版打开对照。

| 版本 | 样片 | 第 15 帧的实际输入 |
| --- | --- | --- |
| 初剪 R1 | [播放](renders/R1.mp4) · [工程](projects/R1.edit.json) · [回执](receipts/R1.receipt.json) | [出发](assets/depart.png) ＋ [行走](assets/walk.png) |
| 重剪 R2 | [播放](renders/R2.mp4) · [工程](projects/R2.edit.json) · [回执](receipts/R2.receipt.json) | [到位](assets/arrive.png) ＋ [行走](assets/walk.png) |
| 试改 R3 | [播放](renders/R3.mp4) · [工程](projects/R3.edit.json) · [回执](receipts/R3.receipt.json) | 从 R2 复制，改变淡化时机后重新渲染；R1、R2 文件不变。 |

两份输入会在交叉淡化中同时出现。第 15 帧按从 1 起计、10 帧/秒，对应约 1.4 秒。工程和输入文件摘要、成片实际解码的摘要都在[输出记录](summary.json)和各版回执。还有一份与「出发」逐字节相同、但没参与制作的[相同画面](assets/depart-lookalike.png)，用于检查系统不会只凭画面相同就认作来源。回执中逐帧展开仅供测试，不是产品存储方案。

复跑：需要 Node 26、FFmpeg 和 FFprobe。在仓库执行 `node --test test/media-edit-fixture.integration.ts`，再用 `node test/media-edit-fixture.ts .scratch/media-fixture` 生成一套新样片和回执。此媒体测试不加入默认测试，以免要求所有开发环境安装 FFmpeg。
