# 性能测量脚本

改性能相关的代码前后，用同一套脚本、同一组样本各测一遍，对比数字。这些脚本**测的是当前代码**：
引擎、数据层的部分都从编译产物（`app/dist-desktop`）里 import 真实实现（`PpOcr`、`FrameDeduper`、`Store`、
`queryCommands`、`openDatabase`……），不在脚本里复制一份逻辑，所以代码改了不用改脚本。

## 规矩

- **样本不进仓库。** 样本帧是你自己的截图，数据库快照里是你全部的 OCR 文字，都只放在仓库外的本地文件夹里，
  脚本通过参数读。`bench-ocr.mjs --out`、`ab-ocr.mjs` 的输出里也有识别出来的文字，用完删掉，不要提交。
- **不往应用的真实数据目录里写，也不往仓库里写。** 所有要写的位置（`--out`、`--out-dir`、`--data-dir`、快照目录、
  `.ps1` 的 `-Out`）都会检查：落在 `%APPDATA%\ScreenMemoDesktop`（macOS `~/Library/Application Support/ScreenMemoDesktop`）
  里、或者落在仓库目录里（仓库的 `.gitignore` 不覆盖这些路径，一个 `git add -A` 就提交了）都拒绝。
  `.mjs` 走 `lib.mjs` 的 `assertWritable`，`.ps1` 走 `perf-guard.ps1` 的 `Assert-PerfOutPath`。
  真实数据库只会被**只读**打开，或者先用 `VACUUM INTO` 拷一份快照再折腾快照。真实的模型目录只读，先拷进临时目录再加载。
- **脚本自己建的、含隐私数据的临时目录退出时删掉**（包括出错和 Ctrl+C）：`bench-queries.mjs` 的自动快照、
  `snapshot-db.mjs` 没给 `--out-dir` 时拍了一半的快照。删不掉（文件还被占着）会打印路径，请手动删。
- **跑引擎基准（OCR、截图编码）前先在应用里暂停录制**，不然录制引擎和基准抢 CPU，数字不可比。
  暂停不了就用 `ab-ocr.mjs` 让新旧两版交替各跑 2 遍（A B A B）抵消负载漂移，并记下当时的系统负载。
- 结果里都带一份 `machine`（CPU 型号、核数、内存、node 版本），换机器的数字不要直接比。

## 准备

```powershell
cd app
node scripts/build-desktop.mjs          # 把 desktop/ 编译到 dist-desktop/（脚本 import 的就是它）
node scripts/perf/pick-frames.mjs --out D:\perf-samples\frames   # 挑一组样本（只做一次，之后固定用这组）
```

- 每个脚本都支持 `--help`。
- 选项也可以用环境变量给：`--frames` 没给时读 `SCREENMEMO_PERF_FRAMES`，`--models` 读 `SCREENMEMO_PERF_MODELS`，
  依此类推（`SCREENMEMO_PERF_` + 选项名大写、横线换下划线）。例外：`ab-ocr.mjs` 起的子进程不继承
  `SCREENMEMO_PERF_SESSION / _DIST / _OUT / _NAME / _REC_CACHE`（这几项按变体给），免得 shell 里留着的值悄悄混进基线。
- 要对比改动前的版本：把旧版本编译到另一个目录（例如另开一个 git worktree 编译），用 `--dist <那个目录>`
  （或 `ab-ocr.mjs` 的变体里写 `"dist"`）。第一期之前的编译产物（`84968e3` 以前）没有导出 `OCR_SESSION_OPTIONS`、
  `REC_BATCH_SIZE`：对它不能用 `--session`（会直接报错），结果里的批大小、宽度上限记为 `null`。
  旧产物缺的东西结果里都如实标注：没有 `tuneSharp` 时 `tuneSharp` 记 `"unavailable"`（sharp 是默认设置，不会标成引擎设置）；
  没有识别结果缓存（`cd6cb2d` 以前）时 `recognitionCache` 记 `null`；没有常驻连接（`data/connection.js`）时
  `bench-queries.mjs` 只测「每次开库」，`--explain` 也在这种方式下记 SQL。
- `.mjs` 不在两个 tsconfig 的 include（`src`、`desktop/**/*.ts`）里，文件名也不是 `*.test.*`，tsc / vitest 都不会收进去。
- `.ps1` 存成带 BOM 的 UTF-8，Windows PowerShell 5.1 才能正确读中文。

## 和计划里测量表的对应

| 测量表里的指标 | 用哪个脚本 |
|---|---|
| 每帧 OCR CPU / 墙钟 / 峰值 RSS（同一组样本） | `bench-ocr.mjs`；前后对比用 `ab-ocr.mjs` 交替跑；文字有没有变用 `compare-ocr.mjs` |
| 截图、编码、去重每帧 | `bench-capture.mjs` |
| 引擎在线采样 10 分钟（正常使用） | `sample-engine.ps1` + `db-check.mjs`（存帧数、待 OCR 数） |
| 屏幕不动 5 分钟 | `sample-engine.ps1`（看平均核数、工作集） |
| 截图循环内存 | `bench-loop.mjs` |
| 窗口可见时每分钟起几个 PowerShell | `count-spawns.ps1` |
| day_frames（今天 / 最大一天）、home_stats、开库开销 | `bench-queries.mjs`（自动对快照跑；`snapshot-db.mjs` 可以单独拍快照复用） |
| 启动器存活时间和峰值 | `launcher-probe.ps1`（打包版） |
| 登录后 60 s 的进程 | 手测：注销再登录，60 s 后跑 `procs.ps1` |
| Electron 各状态的内存（发行版） | 手测：窗口开着时跑 `procs.ps1` / `sample-app.ps1`，关窗口后再跑一次 `procs.ps1`（应当一个 Electron 进程都不剩） |
| OCR 空闲时卸载模型能省多少（第 2 期 RSS 目标） | `bench-ocr-mem.mjs` |

## 各脚本

### pick-frames.mjs — 挑样本帧

从最近 `--days`（默认 7）天里帧数最多的前 `--apps`（默认 12）个应用，每个随机挑 `--per-app`（默认 2）帧已经 OCR 过的，
拷到 `--out`，文件名改成「帧 id.扩展名」，再写一份 `meta.json`。数据库只读打开（默认应用数据目录里的库，`--db` 可换）。
`--out` 不能在仓库里、不能在应用数据目录里、必须是空目录。

### bench-ocr.mjs — 每帧 OCR 开销

```powershell
node scripts/perf/bench-ocr.mjs --frames D:\perf-samples\frames --out D:\perf-samples\out\after.json
```

用引擎的 `PpOcr` 把样本识别一遍。会话参数、每批行数、宽度上限、识别结果缓存的大小都是当前 `ocr.ts` 的；
建 `PpOcr` 前和引擎的 OCR 工作线程一样调一次 `tuneSharp()`（结果里 `settings.tuneSharp`：`tuned`，旧产物没有是 `unavailable`）。

热身（第一次推理要建线程池、分配内存）用的是一张**合成图**：第一帧反色 + 左右镜像，不计入、也不在测量集里。
不能拿样本里的帧热身——识别结果缓存按送进识别模型的像素记，热身过的那帧再计入测量时几乎每行都命中，
每帧 CPU 会少算（24 帧的样本上约 3%）。反色后每个文字框的像素都和原帧不同，测量帧要命中热身留下的缓存条目，
得有一行文字和「反色又镜像」的文字逐像素相同，实际上不会发生。
第一帧检测不到文字时换第二、三帧合成；都没有文字会提示「识别模型没热身」。

- 输出：每帧 CPU 秒 `cpuPerFrame`、墙钟秒 `wallPerFrame`、检测 / 识别推理各占多少 CPU（`stageCpuPerFrame`，
  `other` 是解码、缩放、裁切、CTC 这些前后处理）、识别张量最大宽度、加载模型前后 / 结束 / 峰值 RSS，
  以及实际用的会话参数和批大小。行数有三个数，前后对比时看对的那个：
  `avgLines` 是输出文字的平均行数；`recBoxesPerFrame` 是每帧送进识别模型的文字框数（各批的 N 相加，和批大小无关）；
  `recRunsPerFrame` 是每帧跑了几次识别推理（现在一行一批，等于文字框数；旧代码 8 行一批时约为它的 1/8）。
  有识别结果缓存时，命中的行不跑识别模型，`recBoxesPerFrame` / `recRunsPerFrame` 只数没命中的行。
- `recognitionCache`：识别结果缓存（`PpOcr.recognitionCacheStats()`）在测量帧上的情况，热身的不算。
  - `hits` 命中、没跑识别模型的行数；`misses` 没命中、跑了模型的行数（各遍合计）。`hits + misses` 是总行数，
    一行一批时约等于 `avgLines × 帧数 × 遍数`，`misses` 约等于 `recBoxesPerFrame × 帧数 × 遍数`。
  - `hitRate` = `hits / (hits + misses)`。识别推理的 CPU 大致按 `1 − hitRate` 缩小（命中的行还要缩放、算一次哈希，
    但远小于推理），所以整帧 CPU 的节省小于命中率。命中率取决于样本帧彼此有多像：`pick-frames.mjs` 挑的是 7 天里
    各应用随机的帧，帧与帧隔得远，命中率低（`ocr.ts` 注释里隔几小时到几天的 27 帧上是 11%）；连续录下来的帧菜单、
    标题栏、侧栏、没滚动的正文都不变，命中率高得多（连续 30 帧上 36%）。引擎按录制顺序识别连续的帧，
    实际命中率更接近后一种，随机样本上量到的偏保守。样本很少（`--limit` 几帧）时命中率没什么意义。
  - `entries` 是结束时缓存里的条数（含热身留下的 `warmupEntries`），上限是 `settings.recCacheEntries`；
    到了上限说明缓存装不下这组样本，最旧的被挤掉了。
  - `enabled: false`：用 `--rec-cache 0` 关掉了。`recognitionCache: null`：这份编译产物没有这个缓存（`cd6cb2d` 以前）。
- `byPass`：每一遍各自的每帧 CPU、墙钟和命中率 `recCacheHitRate`。有缓存时第 2 遍起这组样本的每一行都已经在缓存里，
  命中率接近 100%，相当于「屏幕完全不动」，每帧 CPU 会低很多。所以和没有缓存的旧产物比每帧 CPU 时用 `--passes 1`
  （噪声靠 `ab-ocr.mjs` 的 `--rounds` 抵消）；想看缓存之外的改动，用 `--rec-cache 0` 把缓存关掉再比。
- `--rec-cache <n>`：识别结果缓存的条数上限，`0` 关掉；默认是 `ocr.ts` 的 `REC_CACHE_ENTRIES`。旧产物上不起作用（会提示）。
- `--models <dir>`：模型来源（只读），默认应用数据目录下的 `models`；会先拷进临时目录。
- `--tier best|medium|mobile`、`--limit <n>`、`--passes <n>`、`--below-normal`（降优先级，和引擎一样）。
- `--session '<json>'`：只在本进程里覆盖会话参数做实验，例如 `'{"intraOpNumThreads":4,"extra":{}}'`
  （`extra: {}` 就是去掉「线程池不自旋」）。
- `--out`：汇总 + 每帧识别文字，给 `compare-ocr.mjs` 用。**含隐私文字。** 所在目录不存在时开跑前先建好
  （建不了、不能写就直接报错，不会等识别跑完才失败）。

### ab-ocr.mjs — A/B 交替

```powershell
node scripts/perf/ab-ocr.mjs --frames D:\perf-samples\frames --rounds 2 `
  --variant '{\"name\":\"before\",\"dist\":\"D:\\old-build\\dist-desktop\"}' `
  --variant '{\"name\":\"after\"}'
```

每个变体每遍起一个新的 node 进程跑 `bench-ocr.mjs`，按 A B A B 交替，最后按变体取中位数列表。
变体可以写 `dist`（另一份编译产物，没写就显式用 `app/dist-desktop`）、`session`（覆盖会话参数）和
`recCache`（同 `--rec-cache`，`0` 关掉识别结果缓存）。
每遍打一行结果，汇总表里「识别缓存」一列是 `recognitionCache` 的命中率（命中/未命中，条目数），各取中位数：
「无」是产物里没有这个缓存，「关」是变体写了 `"recCache": 0`。拿新产物和旧产物比时，每帧 CPU 的差里有一部分来自缓存，
看这一列知道占了多少；要把缓存的效果分开，加一个 `{"name":"after-nocache","recCache":0}` 变体一起跑。
每次的结果 JSON 在 `--out-dir`（默认新建临时目录）；中途有一遍失败时，报错里会带上这个目录（已跑完的结果含识别文字，记得删）。
`--frames/--models/--tier/--limit/--passes/--below-normal` 原样转给 `bench-ocr.mjs`。

### compare-ocr.mjs — 识别文字有没有变

```powershell
node scripts/perf/compare-ocr.mjs --base before.json after.json
node scripts/perf/compare-ocr.mjs --db $env:APPDATA\ScreenMemoDesktop\screenmemo.db after.json
```

相似度 = 1 − 编辑距离 / 较长一方字数（去掉空白），`identical` 是完全相同的帧数，`charRecall` 是基准里的字符有多少还在
（衡量「还能不能搜到」）。`--db` 时和引擎存进库里的文字比（只读打开；样本文件名得是帧 id，只比 `ocr_engine` 相同的行，
`--any-engine` 不限）。注意库里的文字是当时的代码识别的，改过识别参数后本来就会有差别。

### bench-capture.mjs — 采集主线程每帧开销

助手回传解析（JSON + base64）、`FrameDeduper.changed` 去重、`Store.saveFrame` 存帧（编码 + sha256 + 写文件 + 写库，
编码设置取 `CaptureRules` 的默认值，写进临时数据目录）各要多少 CPU / 墙钟毫秒。原生助手截到的是带 alpha 的 PNG，
脚本把样本转成 RGBA PNG 模拟。`--untuned` 不调 `tuneSharp()` 做对比；`--alt` 另外测几种备选编码（只用 sharp）。
默认用前 20 帧（`--limit`）。

### bench-loop.mjs — 采集循环的内存

按引擎主线程的流程（解析 → 去重 → 存帧）把样本跑 `--passes`（默认 2）遍，报结束时 RSS、峰值、堆、CPU 秒。
默认和引擎一样先 `tuneSharp()`，`--untuned` 对比 sharp 默认设置。结果里 `mode` / `tuneSharp` 按实际情况标：
`tuned`「引擎设置（tuneSharp）」、`untuned`、`unavailable`（旧产物没有 `tuneSharp`，跑的其实是 sharp 默认设置）。
`bench-capture.mjs` 的结果里也是这两个字段。

### bench-ocr-mem.mjs — OCR 工作线程的内存走势

在 worker_thread 里（和引擎一样）建 `PpOcr`，依次报：空 node、模型加载完空闲、识别 `--limit`（默认 12）帧后、
`close()` 释放会话后、线程退出后的 RSS。用来估「空闲时卸载模型」能省多少。

### snapshot-db.mjs — 数据库快照

只读打开来源库（默认应用数据库，`--source` 可换），`VACUUM INTO` 到 `--out-dir`（默认新建临时目录）。
快照可以给 `bench-queries.mjs --data-dir` 反复用。`--out-dir` 里已经有 `screenmemo.db`（可能是你自己的备份）时默认拒绝，
加 `--force` 才覆盖，覆盖时连同 `screenmemo.db-wal / -shm` 一起删（免得上次没关干净的 WAL 被回放进新快照）。
拍到一半出错时半份快照会被删掉。

### bench-queries.mjs — 界面轮询的查询

```powershell
node scripts/perf/bench-queries.mjs --explain                      # 自动拍快照、跑完删掉
node scripts/perf/bench-queries.mjs --data-dir D:\perf-samples\snap  # 复用已有快照
```

把 `SCREENMEMO_DATA_DIR` 指到快照目录，用数据层自己的 `queryCommands` 测：首次开库（含快照上的迁移）、
`openDatabase()+close` 的单次开销、`home_stats`、今天和最大一天的整天 `day_frames`、`day_ocr_progress`，
每项分「每次开库」和「常驻连接」（数据 worker 现在的用法）两种；再列整天帧的 JSON / 结构化克隆大小。
`--explain` 记下每条命令实际执行的 SQL（包一层 `DatabaseSync.prepare`），打印 `EXPLAIN QUERY PLAN`（看有没有走索引）。
有常驻连接时在常驻连接下记，而且先空跑一条命令把常驻连接打开，迁移检查的语句不会混进来；
没有常驻连接的旧产物在「每次开库」下记：先记下单纯开一次库会 prepare 哪些语句（迁移检查），记命令时把它们减掉
（命令自己的 SQL 恰好和迁移检查同一句的话会一起被减掉，打印里会说减了几条）。
快照会被迁移，所以 `--data-dir` 只能是副本（指到应用数据目录、仓库里都会被拒绝）。
自动拍的临时快照在退出时删掉——包括拍到一半出错、跑的过程中出错、按 Ctrl+C（同步的 `VACUUM INTO` 要等它拍完才响应）；
只有拍完整了又给了 `--keep` 才保留并打印路径。

### db-check.mjs — 在线采样的配套

只读打开数据库（默认应用数据库），报最近 `--since` 秒（默认 600）存了几帧、帧间隔中位数 / p10 / p90、
待 OCR 数、失败数、各 OCR 引擎的帧数、总帧数和总大小。

### sample-engine.ps1 — 引擎在线采样

```powershell
powershell -File scripts/perf/sample-engine.ps1 -Seconds 600
node scripts/perf/db-check.mjs --since 600
```

每 `-Step` 秒（默认 5）记一次录制引擎和它的子进程（原生助手）的 CPU 累计秒、工作集、私有内存、线程数，写 CSV
（`-Out`，默认系统临时目录；给了的话开始前就检查，不能在应用数据目录或仓库里），结束时给每个进程的 CPU 秒、平均核数、内存平均 / 最大。合计 CPU 秒除以
`db-check.mjs` 的 `savedInWindow` 就是每帧 CPU 秒。`-EnginePid` 不给时自动找命令行带 `engine\main.js` 的进程。
「屏幕不动 5 分钟」也用它（`-Seconds 300`，看平均核数和工作集）。

### count-spawns.ps1 — 主进程起子进程的频率

窗口开着时数 `-Seconds`（默认 60）秒内主进程新起了几个 `-ChildName`（默认 `powershell.exe`）。
`-MainPid` 不给时自动找（打包版 `ScreenMemoDesktop.exe`、开发版 `electron.exe` 里不带 `--type=` 的那个）。
100 ms 查一次，特别短命的进程可能漏数。

### sample-app.ps1 — Electron 各进程

一段时间里主进程、渲染、GPU、utility 各进程的 CPU 秒、平均核%、工作集（当前 / 最大）、私有内存，
以及这段时间主进程起的短命子进程（powershell / reg / conhost）和它们的命令行。`-Out` 另存一份结果（检查同上）。

### procs.ps1 — 进程快照

列出和 ScreenMemo 有关的进程（主进程、子进程、引擎、原生助手）和内存合计。`-Pattern` 可换匹配规则。

### launcher-probe.ps1 — 登录启动器

```powershell
powershell -File scripts/perf/launcher-probe.ps1 -Exe "<安装目录>\ScreenMemoDesktop.exe" -Runs 3
```

用 `--background` 启动应用（登录项的启动方式），量启动器进程的存活毫秒数、峰值工作集、私有内存，以及拉起了几个引擎进程。
第一次是冷缓存，后面几次是热缓存。

- **默认不碰真实数据**：每次运行在系统临时目录下建一个新的数据目录，`SCREENMEMO_DATA_DIR` 指过去，
  里面的 `config.json` 打开了「登录时后台录制」（`open_at_login`、`open_at_login_ack`），量到的是真实的拉引擎路径；
  `engine.log`、`desktop-profile` 都只写在临时目录。
- **每次量完立即结束这次拉起的引擎**（连同原生助手等子进程），启动器超时没退出也会被结束；全部跑完删掉临时目录、
  恢复原来的 `SCREENMEMO_DATA_DIR`。引擎被结束前的一两秒里会在临时目录截几张屏。
- `-UseRealDataDir`：改用当前环境的数据目录（没设 `SCREENMEMO_DATA_DIR` 就是应用的真实数据目录）。会往真实的
  `engine.log` 追加记录，开了自启时引擎会往真实库里录；量完照样结束它，不会悄悄恢复录制。

## 没有收进来的

- 截图裁切缓存命中率（旧 `bench-cache.mjs`）：需要一份 OCR 内部函数（检测框、裁切）的拷贝，和「测当前代码」冲突；
  不在测量表里。真要做按文字行缓存时，再把需要的函数从 `ocr.ts` 导出来测。
- 查询修法验证（旧 `fixes.mjs`）：当时是在快照上手工建索引看前后差别，索引已经进了 schema；
  现在用 `bench-queries.mjs --explain` 看实际 SQL 有没有走索引。
- Electron 内存 harness：它要在一个自制的 Electron 主进程里模拟应用的 IPC，等于复制主进程逻辑；
  现在关窗口就整个退出，直接对真实应用跑 `procs.ps1` / `sample-app.ps1` 即可。
- 启动器模拟器（旧 eprobe）：当时启动器还没写，用假应用模拟；现在 `launcher-probe.ps1` 直接量真实启动器。
