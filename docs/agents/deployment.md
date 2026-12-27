# 更新统一入口的 Pi Switchboard

正式地址是 [https://bs.pc/switchboard/](https://bs.pc/switchboard/)。现有 Nginx 在认证后去掉 `/switchboard/` 前缀，转发到 `127.0.0.1:4317`。资源和 API 均使用相对地址。不要用演示环境替换这个上游。

1. 在仓库根目录用 Git Bash 运行 `unset NODE_OPTIONS` 和 `export npm_config_script_shell='C:/Program Files/Git/bin/bash.exe'`。先在隔离目录按锁文件构建、验证，覆盖 `/switchboard/` 子路径。不要把测试数据写入正式库。
2. 用监听端口、进程命令行和工作目录确认现有服务属于本项目。检查 `.switchboard/board.sqlite` 和已有的 `.switchboard/practice/board.sqlite`。在各自存在的 `runs` 和 `mail` 表中检查状态为 `running` 的记录。有执行时等它结束，不能自行中止。备份业务库、示例目录和私有会话，包括已有的演练工作区，记录备份位置。
3. 只停止已确认的 Switchboard 进程，确认端口已释放。在本仓库运行 `npm run build`，使用 `PORT=4317 SWITCHBOARD_DIR=.switchboard SWITCHBOARD_PRACTICE=1 node src/server.ts` 后台启动，日志写入本机忽略目录。不要设置 `SWITCHBOARD_LAB`。演练入口按需创建单独的子进程；随产品保留 `test/fixture.ts` 和 `test/provider.ts`。前后端必须一起更新，不能只替换静态文件。
4. 确认新进程监听 127.0.0.1:4317，`/api/desk` 返回 200、`lab` 为 false，正式数据保留，首页的资源请求和 API 没有跳到站点根目录。核对统一入口链接与认证。可用已有登录态时，从门户进入并刷新；无法登录时分别验证实际网关登录保护、本机正式页面和隔离代理下的完整路径，明确报告未验证的环节。检查 `/switchboard/practice/` 的认证、相对路径、演练区 `lab: true` 和正式区 `lab: false`。不要为验证发起真实委派。
5. 交付时给出固定入口和验证结果。若升级失败，先保留现场，按原版本和备份复核兼容性。不得未经确认覆盖新数据、停用认证或重启其他服务。
