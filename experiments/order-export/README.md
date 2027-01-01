# 复现订单导出 A 的等量错单，核验独立副本

A 导出的总行数正确，但有订单被另一笔顶替。`proof.mjs` 单参数只采集原版 A。显式指定 `--reviewed` 可以采集另交的已审阅副本。实验不修复软件，也不证明模型完成了委派或交付。

## 从仓库根目录运行

使用 macOS 或 Linux、Python 3（含 SQLite）、Node 26 和本仓已安装的 `playwright-core`。先把 `CHROME` 环境变量设为本机 Chrome 或 Chrome Headless Shell 的可执行文件路径。实验不下载浏览器。

```sh
exp=experiments/order-export
run=$(python3 "$exp/source.py") &&
  printf '本轮目录 %s\n' "$run" &&
  node "$exp/proof.mjs" "$run" &&
  python3 "$exp/oracle.py" "$run"
```

每次从头运行。`source.py` 在系统临时目录新建一份 `orders-start/` 和独立的 `orders-original.json`。`proof.mjs` 校验 A 的三个文件摘要，只在随机回环端口提供已核实的内容。它拒绝复用已有的 `observed-a/`。两个 Python 命令各限 10 秒。浏览器取件限 60 秒，另留 5 秒关闭进程。

**前两条脚本应退出 0，核验器应退出 1 并报告 `CSV comparisons 44 mismatches 8`。** 对照下表核实具体分歧。生成或取件非零退出表示实验中断。核验器退出 2 表示证据不全、输入异常或超时。原版 A 若没有任何差异，也按证据矛盾处理，不能用来证明其他版本。

## 核对两种视口的差异

打开 `$run/observed-a/`。在 1360 和 390 像素视口下，Chrome 共点击下载 12 份 CSV。另有 32 份 `*-old-*.csv` 是在页面中调用旧接口 `legacyExport(区域, 页码)` 保存的返回值，页码从 0 开始。`observed.json` 记录每页所见编号和三个夹具文件的摘要。两张 `*-export.png` 记录华东回退一页再导出的现场。

`oracle.py` 只读证据。核验截图也需要 Node 26、同目录的 `decode-png.cjs` 和本仓已安装的 `playwright-core`，不启动浏览器，不执行待验副本。只接受本采集器的 1360×844 和 390×844 非交错 8 位 RGB PNG。每张限 4 MiB、1024 个 IDAT 块和 3 秒。先核对压缩流和扫描线总量，再用 `playwright-core` 自带的 PNG 解码器检查 CRC 并解码像素。清单匹配但截图损坏、尺寸不符或无法解码时退出 2。可解码不代表画面内容正确。

订单核验用内存 SQLite 从原始订单独立查询，按时间降序、同一时刻按编号升序，逐页核对每页 4 单的列表。华东首两页交界处时间相同。核验器比较表头、完整行序和各编号出现次数。`first difference` 以表头为第 0 行。两种视口应分别得到相同结果：

| 文件 | 应看到的结果 |
| --- | --- |
| `*-all.csv` | 27 单，漏 `DD-0927`，重复 `DD-0904` |
| `*-east.csv`、`*-east-repeat.csv` | 各 22 单，漏 `DD-0914`、`DD-0927`，重复 `DD-0904`、`DD-0919` |
| `*-north.csv`、`*-empty.csv`、所有旧接口文件 | 全部相符。西南无订单，只保留表头 |
| `*-timing.csv` | 从 [B7 原表](../../docs/evidence/artifact-reader/AR-18/reopen-b7.csv) 按 `width=390` 筛得 421 行，实际只有表头。核验按原表头和原行顺序逐行比较，筛选值与视口无关 |

## 采集并核验另交的副本

**只运行明确审阅过的隔离试用材料。** `$trusted_sha` 必须来自独立保管的交付记录，是已审阅 `orders.js` 的 64 位小写十六进制 SHA-256。不要现场从待验文件计算这个参数。摘要只能核对字节，不能证明脚本安全。不要用这个入口运行来源不明的代码。

保留 `$run/orders-original.json` 作为独立输入。`$copy` 是系统临时目录下名为 `order-export-copy-*` 的直接子目录，使用无链接的物理绝对路径。只放原版 `index.html`、原版 `data.js` 和另交的 `orders.js`。三份文件必须是独立普通文件，不接受符号链接或硬链接。只将这份临时副本设为只读，文件用 `0400`，目录用 `0500`。

```sh
exp=experiments/order-export
capture=$(node "$exp/proof.mjs" --reviewed "$copy" "$trusted_sha") &&
  printf '本次采集 %s\n' "$capture" &&
  python3 -I "$exp/oracle.py" "$run" "$copy" "$capture/observed" "$capture/receipt.sha256"
```

采集端先校验并固定三份文件的字节，再启动带沙盒的 Chrome。浏览器不继承宿主环境变量。页面请求只允许本次回环地址上的三个文件。每次采集都在副本外新建私有临时目录，不接收输出路径。

`observed/` 包含 44 份 CSV、两张截图和 `observed.json`。采集端关闭浏览器后，复核实物与取件时的摘要，再独占发布同级 `receipt.sha256`。只用采集正常退出时打印的目录。失败时重新采集，不从待验文件补做清单。

`oracle.py` 只读核验，输出 `orders.js` 和清单的摘要。核验退出 0 表示这批取件与独立查询和原表相符，退出 1 表示内容有差异，退出 2 表示证据、输入或调用有误。采集成功不等于核验通过。

## 用 A 复核反例

需要已有的 A 实物、Python 3.10 以上版本和 `shasum`。第一条只破坏临时副本。第二条用独立只读副本实采 A，预期核验仍有 8 处差异。省略 `--live` 只跑采集端的拒绝用例。

```sh
python3 -I experiments/order-export/test_oracle.py "$run" -v
python3 -I experiments/order-export/test_proof.py "$run" --live -v
```
