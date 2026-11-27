# deck-pie · YDK 卡组类型判定器

输入 YGOPro 的 `.ydk` 卡组文件，输出**这个卡组是什么卡组**。

判定完全不读取 `.ydk` 文件名，只看卡组里用了哪些卡：卡片的 `setcode` 字段，以及效果文本中 `「…」` / `『…』` 提到的同名卡。达到阈值的系列按**不同卡种数**提取；存在子字段关系时只保留数量更多的那个；合格系列按张数权重排序，只保留前两个名字，例如 `幻影骑士团 超量龙`。如果剩下的怪兽在种族或属性上够 5~10 种，会再补一个「龙族均」「暗属性均」或「暗龙均」。

这个工具不再把单副卡组的卡片构成画成饼图。它的 `label` / `deck_type` 输出可以给以后的饼图生成器直接使用。

![界面](docs/screenshot.png)

## 功能

- 侧栏浏览服务器上的卡组，支持搜索、来源筛选和 `?deck=deck/PK.ydk` 深链。
- 主结果区显示卡组判定、组合系列、合格系列、主判定和总张数。
- 系列来源双通道：
  - 卡片的 `setcode`（4 个打包的 16-bit 系列码，配合 `strings.conf`）；
  - 效果文本中 `「…」` / `『…』` 引用的同名卡。
- 阈值 5–10，默认 5；按**不同卡种数**计数，重复投入的同名卡不重复计数。
- 名称互相包含的系列视为子字段，做并查集聚类后只保留数量更多者；被合并的组会显示 `dropped_by` 证据。
- 合格系列按各系列在卡组中的**张数权重**排序；最多保留前两个名字，其余合格系列标记为「合格·未入选」。
- 完成名字系列后，在未归入这些系列的剩余怪兽中判断种族/属性：同属性/同种族达到阈值输出 `X属性均` / `X族均`；同属性且同种族达到阈值优先合并为 `X龙均` 这类组合均系列，只在名字系列不足两个时补位。
- 组合数量、每个系列的张数/种类/成员卡、均系列证据都会展示。
- 系列证据可点击，筛选下方卡片；卡片可按卡名或密码搜索、展开效果文本。
- 支持本地 `.ydk` 导入（不传服务器）、拖拽多文件、导出判定 JSON。
- Rust 分类核心编译为 WASM，浏览器端运行；Python 服务端提供同一套规则，方便批量调用。
- 服务端只依赖 Python 标准库；前端无 CDN、无框架、无 npm 运行时依赖。

## 快速开始

把 `deck-pie` 放在 YGOPro 根目录下（与 `cards.cdb`、`expansions/`、`deck/` 同级），然后：

```powershell
cd deck-pie
python server.py
```

打开 <http://127.0.0.1:8765/>。默认扫描 `deck/` 下的 81 个卡组；要扫描整个 YGOPro 目录的 587 个 `.ydk`：

```powershell
python server.py --all
```

常用参数：

```text
python server.py --port 9000
python server.py --decks pack          # 相对 --root 的目录
python server.py --decks "D:\...\PK.ydk"
python server.py --root "D:\MyCardLibrary\ygopro"
python server.py --host 0.0.0.0        # 局域网访问，注意无鉴权
```

服务器启动时合并四个卡池：

| 来源 | 内容 |
| --- | --- |
| `cards.cdb` | 基础卡池 15,019 张 |
| `expansions/test-release.cdb` | 新增 204 张 |
| `expansions/test-update.cdb` | 401 张，覆盖基础卡池中的同 ID 卡（含 6 条改订文本） |
| `expansions/宵服卡包.ypk` 内 `宵服卡包.cdb` | 3,916 张 DIY 卡，首次启动时解压到 `data/` 缓存 |
| `data/extra/MengKa.cdb` | 梦卡卡包 3,164 张；其中 471 个 ID 与宵服包重叠，保留宵服版本 |
| `data/extra/manual_cards.json` | 11 张只有图片/Lua、没有 cdb 文本的 DIY 卡 |

合并后 21,843 张卡、964 个系列名。灵摆卡的 `level` 高字节是刻度，服务端读取时已做 `level & 0xFF`。

`data/extra` 是可选的本地补全层：`*.cdb` 会自动加载，`*.conf` 会并入 setname，`manual_cards.json` 用 `cards.setdefault` 补缺；不会覆盖 `cards.cdb`、扩展库或宵服包中已有的卡。补全卡中 `MengKa.cdb` 的文本来自梦卡卡包，手工卡的 `desc` 来自 Lua 注释摘要，均不是官方文本。

## 判定规则

对每个卡组：

1. 统计每张卡的密码与使用张数（`.ydk` 中重复行即多张）。
2. 用 `setcode` 的 4 个 16-bit 字段生成候选系列；用效果文本中的 `「…」`、`『…』` 引用生成提及候选。
3. 同名候选按规范化名称合并（去空格、标点差异），并记录来源是 `setcode` 还是 `mention`。
4. 候选至少包含 2 张不同卡；`qualified` 条件为**该系列成员的不同卡片数 `>= threshold`**（默认 5，范围 5–10）。重复投入不增加卡种数。
5. 名称归一化后互相包含、且长度都至少为 2 的合格组，视为父子字段。用并查集聚类，每个聚类只保留排名最高者；排名先比张数，再比卡种数，最后比名称长度。被淘汰组记录 `dropped_by`，不进入组合。
6. winner 按张数权重排序；取前两个为 `selected`，`label` 用空格连接这两个名字，`primary` 是第一个，`deck_type = label + "卡组"`。合格但未入选的系列保留在 `series` 中；没有 winner 时进入第 7 步。
7. 均系列：取出未被任何 winner 成员覆盖的怪兽，按 `(race, attribute)`、`attribute`、`race` 分组。组合组达到阈值优先，名称为 `属性+种族+均`（如 `暗龙均`）；否则同属性/同种族达到阈值输出 `暗属性均` / `龙族均`。只在 `selected` 不足两个时补一个，且不会同时补单属性均和单种族均。
8. 卡片归属评分依次为：selected、winner、合格、显式 setcode、系列张数、名称长度；因此父系列会优先拿走同时属于父子字段的卡。

默认阈值 5，按不同卡种数计数；用户所说的「5~10 张」按「不同卡种数 `>= threshold`」处理，阈值滑块可调到 10。名字系列和均系列都没有时为「未分类」。

## HTTP API

所有接口返回 UTF-8 JSON，无鉴权，默认只监听 `127.0.0.1`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | `{ok, cards, decks}` |
| GET | `/api/info` | `{ok, cards, setnames, decks, deckRoot}` |
| GET | `/api/decks` | `{ok, count, decks:[{id,name,main,extra,side,total}]}` |
| POST | `/api/classify` | 批量判定；body 见下 |
| GET | `/api/cards?ids=89631139,14558127` | 卡牌详情 |
| POST | `/api/cards` | body `{"ids":[89631139,14558127]}`，最多 30,000 个 |

`POST /api/classify`：

```json
{
  "threshold": 5,
  "decks": "all"
}
```

`decks` 可以是 `"all"`（默认）或卡组 id 数组。`metric` 仍兼容接收，但固定为 `"cards"`（种类阈值）。返回：

```json
{
  "ok": true,
  "threshold": 5,
  "metric": "cards",
  "decks": [
    {
      "id": "deck/PK.ydk",
      "name": "PK",
      "label": "幻影骑士团 超量龙",
      "deck_type": "幻影骑士团 超量龙卡组",
      "primary": "幻影骑士团",
      "total_copies": 62,
      "total_cards": 43,
      "qualified_series": 2,
      "selected_series": 2,
      "combined": ["幻影骑士团", "超量龙"],
      "series": [],
      "assignments": []
    }
  ],
  "summary": [{"label": "幻影骑士团 超量龙", "decks": 1}]
}
```

`qualified_series` 是全部名字 winner 数量，加上真正补位的均系列；`selected_series` 是实际进入 `label` 的数量（最多 2）；`combined` 与 `selected_series` 对应。`series` 同时列出合格但被父子字段归并或未入选的组，带 `kind/selected/qualified/winner/dropped_by` 字段；`kind` 为 `named` 或 `uniform`。

## 重新编译 WASM

只有修改 `core/src/lib.rs` 时才需要 Rust；日常运行直接用仓库里的 `web/card-pie-core.wasm`。

```powershell
rustup target add wasm32-unknown-unknown
powershell -NoProfile -ExecutionPolicy Bypass -File .\build.ps1
```

或手动：

```powershell
cargo build --manifest-path core\Cargo.toml --target wasm32-unknown-unknown --release
copy core\target\wasm32-unknown-unknown\release\deck_pie_core.wasm web\card-pie-core.wasm
```

`build.sh` 是 Linux/macOS 版本。当前产物约 135 KB。

WASM ABI：

```text
alloc(len) -> ptr          分配输入缓冲区
dealloc(ptr, len)          释放
classify(ptr, len) -> len  分类，返回结果字节数
result_ptr() -> ptr        结果缓冲区
result_len() -> len        结果长度
```

输入是 UTF-8 TSV，每行一条记录：

```text
T<TAB>阈值<TAB>cards
S<TAB>setcode<TAB>base64(系列名)
C<TAB>密码<TAB>base64(卡名)<TAB>base64(效果文本)<TAB>setcode逗号分隔<TAB>type<TAB>race<TAB>attribute
D<TAB>base64(卡组id)<TAB>base64(卡组名)<TAB>main逗号分隔<TAB>extra逗号分隔<TAB>side逗号分隔
```

输出 JSON 顶层为 `ok,threshold,metric,decks,summary`；每个 deck 包含 `label,deck_type,primary,total_copies,total_cards,qualified_series,selected_series,combined,series,assignments`。`series` 额外带 `kind/selected/race/attribute`。不再有 `segments` / `other_*` 饼图字段。

## 目录结构

```text
deck-pie/
├─ server.py              # 标准库 HTTP 服务 + 卡池/卡组读取 + Python 判定镜像
├─ build.ps1 / build.sh   # Rust -> WASM 构建
├─ core/
│  ├─ Cargo.toml
│  └─ src/lib.rs          # 判定核心（零依赖）
├─ web/
│  ├─ index.html
│  ├─ style.css
│  ├─ app.js              # 前端交互与 WASM 调用
│  └─ card-pie-core.wasm  # 构建产物（已包含）
├─ srvpro3-adapter/       # srvpro3 的 WASM 适配器
│  ├─ gen_mentions.py     # 生成「卡号 -> 卡名记述」快照
│  ├─ src/
│  ├─ srvpro3-adapter.wasm
│  └─ README.md
├─ data/                  # 本地卡池补全层（不提交到 git）
├─ docs/screenshot.png
├─ test_wasm.mjs          # 合成数据单测
├─ compare_wasm.mjs       # WASM 与 Python 真实数据对拍
└─ ui_test.mjs            # 可选：Chrome DevTools 交互测试
```

`data/` 是可选的本地数据目录，已在 `.gitignore` 中排除；仓库只保留源码、构建产物和测试脚本。首次使用 `data/extra/MengKa.cdb` 等补全卡时，需要从自己的卡包复制进去。

## srvpro3 适配器

`srvpro3-adapter/` 是给 srvpro3 v0.0.9 的 `[cards] wasm` 使用的独立 WASM。它满足 srvpro3 的 ABI（`allocate/classify_deck/release`），而不是主前端的 `alloc/classify/result_ptr` ABI：

```powershell
cd srvpro3-adapter
C:\Users\asus\.cargo\bin\cargo.exe build --target wasm32-unknown-unknown --release
Copy-Item target\wasm32-unknown-unknown\release\srvpro3_adapter.wasm .\srvpro3-adapter.wasm -Force
```

srvpro3 只传卡号和 setcode，不传卡名/效果文本。适配器用 `gen_mentions.py` 从本地 cdb 预生成 `卡号 -> 「…」引用名` 表，再和 setcode 一起判定；同样采用不同卡种数阈值、前二权重和种族/属性均判定，因此妖崔这类“效果文本里记述某卡名”的 DIY 卡组也能识别。新增或改卡后需要重新生成并编译，详见 `srvpro3-adapter/README.md`。

## 测试与验收

```powershell
node test_wasm.mjs
```

用合成卡组验证 WASM ABI、合格阈值、父子字段归并、组合命名和卡片归属。

真实数据对拍：

```powershell
# 终端 1
python server.py --all --port 8766

# 终端 2
$env:DECK_PIE_BASE = "http://127.0.0.1:8766"
node compare_wasm.mjs
```

在本机对 `--all` 的 587 个 `.ydk` 跑过：

```text
decks: 587
WASM/Python mismatches: 0
total_copies: 23,832
total_cards: 20,511
distinct labels: 355
combined decks: 301
decks with uniform series: 178
unclassified: 122（大多数是 pack/ 下的卡包收录表，不是实际卡组）
Python /api/classify(all): 约 0.4 秒
```

`ui_test.mjs` 需要 Chrome 以 `--remote-debugging-port=9222` 启动，覆盖阈值 5→10、系列筛选、卡片搜索/展开、本地导入、导出和卡组切换；本机 16 项检查全部通过。阈值升到 10 时 `deck/PK.ydk` 会从 `幻影骑士团 超量龙` 变成 `幻影骑士团 暗属性均`。

## 数据与限制

- `.ydk` 是纯文本：`#main` / `#extra` / `!side` 分区，每行一个 8 位密码；重复行表示复数张。密码可以 100% 提取。
- 卡名、类型、攻守、等级、种族、属性、效果文本来自 cdb；本项目卡池覆盖 587 个卡组的 23,847 张卡、15,217 个不同密码，其中 15,133 个可解析。
- `deck_export/missing_cards.csv` 原来的 104 个缺失密码中，`data/extra` 已补全 27 个（16 个来自 `MengKa.cdb`，11 个来自手工 Lua 注释），仍有 **77 个未解析**，分布在 26 个卡组。全量 587 个 `.ydk` 另包含 7 个只在 `pack/` 等目录出现的缺失密码，因此 `/api/cards` 的 all 口径 unique missing 为 **84**。无法取得卡名/效果的密码不会杜撰。
- `.ydk` 和 cdb 都不包含「卡包编号」（如 `PAC1-JP001`）。cdb 的 `setcode` 是系列字段，不是卡包编号。
- `pack/` 下 424 个文件是卡包收录列表而非实际卡组；`--all` 会把它们也列出来，默认的 `deck/` 更适合看卡组。
- DIY 卡的中文文本来自社区 cdb，效果解释与官方裁定可能不同。
- 判定是启发式的：短字段、泛用 setcode、DIY 文本都可能产生噪声；核心内置了常见泛用词过滤，但不能替代人工确认。

## 部署提示

- 这是单机工具，没有登录、限流或 CSRF 防护。默认绑定 `127.0.0.1`；要放到公网，请在前面加反向代理、鉴权和 HTTPS，不要直接暴露 `--host 0.0.0.0`。
- 只有一个 Python 进程时，卡池在启动时载入内存；修改 cdb 后需要重启。
- 如果只想看某几个卡组，用 `--decks` 指向目录或单个 `.ydk` 文件。
- 浏览器需要支持 WebAssembly；主流 Chrome/Edge/Firefox/Safari 均可。
