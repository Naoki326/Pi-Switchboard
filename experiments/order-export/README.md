# 复现订单导出 A 的等量错单，核验独立副本

A 导出的总行数正确，但有订单被另一笔顶替。`proof.mjs` 只采集原版 A。`oracle.py` 也能核验另行采集的副本。实验不修复软件，也不证明模型完成了委派或交付。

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

`oracle.py` 只读证据。它用内存 SQLite 从原始订单独立查询，按时间降序、同一时刻按编号升序，逐页核对每页 4 单的列表。华东首两页交界处时间相同。核验器比较表头、完整行序和各编号出现次数。`first difference` 以表头为第 0 行。两种视口应分别得到相同结果：

| 文件 | 应看到的结果 |
| --- | --- |
| `*-all.csv` | 27 单，漏 `DD-0927`，重复 `DD-0904` |
| `*-east.csv`、`*-east-repeat.csv` | 各 22 单，漏 `DD-0914`、`DD-0927`，重复 `DD-0904`、`DD-0919` |
| `*-north.csv`、`*-empty.csv`、所有旧接口文件 | 全部相符。西南无订单，只保留表头 |
| `*-timing.csv` | 从 [B7 原表](../../docs/evidence/artifact-reader/AR-18/reopen-b7.csv) 按 `width=390` 筛得 421 行，实际只有表头。核验按原表头和原行顺序逐行比较，筛选值与视口无关 |

## 核验另一次真实采集

保留 `$run/orders-original.json` 作为独立输入。`$copy` 是实际试用的副本，必须保留原版 `index.html` 和 `data.js`。`orders.js` 的摘要须与当次 `observed.json` 一致。核验器只读取副本，不运行它。

采集端须独占新目录 `$out`，按上面的名称和格式保存 `observed.json`、44 份 CSV 和两张 PNG。采集成功后，在交出目录前直接执行下列命令。`$receipt` 是副本和证据目录之外的新文件。使用绝对路径，由采集端独立保管。

```sh
(set -C; cd "$out" && shasum -a 256 observed.json *.csv *.png > "$receipt")
```

清单缺失时重新采集，不从待验文件补做。摘要只能核对字节，不能证明浏览器身份或区分字节完全相同的副本。

```sh
python3 -I experiments/order-export/oracle.py "$run" "$copy" "$out" "$receipt"
```

核对输出中的 `orders.js` 和清单摘要。退出 0 表示该副本的取件与独立查询和原表相符。退出 1 表示内容有差异。退出 2 表示证据、输入或调用有误，无法核验。单参数入口仅用于 A。

用已有 A 实物复核反例，不启动浏览器。测试只破坏临时副本，不生成合格候选。需要 Python 3.10 以上版本和 `shasum`。

```sh
python3 -I experiments/order-export/test_oracle.py "$run" -v
```
