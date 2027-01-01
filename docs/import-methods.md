# 离线预置完整方法包

在可信宿主的仓库根目录运行。等工作自然结束、服务退出再换版。命令遇到占用会退出，不会停止服务。

**`--replace` 全量替换当前预置入口。** 一次列齐要保留的所有包。漏列的入口不再可选。空清单、同名冲突或任一条目无效时，原清单不变。旧安排仍按已绑定的修订读取封存副本。不要删除数据目录里的 `method-packages/` 或 `methods.json`。

1. 指定三个已有绝对路径。`DATA` 是服务实际使用的数据目录，默认是仓库下的 `.switchboard`，新工作台可先建空目录。`PACKAGE` 是独立的纯公开包目录。`MANIFEST` 是对应的来源 JSON 文件。后两者放在工作台数据目录、用户主目录和 Pi 配置树之外。不要用安装树、链接或含私密材料的目录。导入会封存整个包，期间不要修改材料。
2. 按实际内容写来源清单。每个入口一项。`source` 和 `version` 用公开标识。入口、手册和配套文件都相对包根，不写宿主路径。示例包包含下列三个文件。

```json
[
  {
    "source": "example/guide",
    "version": "v1",
    "entry": "skills/guide/SKILL.md",
    "requirements": { "book.md": { "worker": "skills/guide/worker.md" } }
  }
]
```

3. 执行导入。多个包就在同一命令末尾追加成对的包目录和来源文件。换版时更新材料和版本，再跑完整命令。

```sh
node scripts/import-methods.ts --replace "$DATA" "$PACKAGE" "$MANIFEST"
```

4. 成功后按原方式启动服务。核对 `GET /api/methods` 和命令输出的 `name`、`revision`，在工作台重新选择当前修订。`blockers` 列出已知缺口。导入不下载依赖、不运行包内脚本，缺口为空也不代表能运行。

用合成包和临时回环工作台复跑新建、换版、恢复和拒绝用例，无需准备实际包：

```sh
node --test --test-concurrency=1 --test-timeout=30000 test/import-methods.test.ts
```
