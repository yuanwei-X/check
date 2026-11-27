# srvpro3 WASM 分类适配器

srvpro3 v0.0.9 的 `cards.wasm` 接口与主分类器的 `card-pie-core.wasm` 不同，直接使用主 WASM 会报：

```text
WASM 缺少 allocate(i32) -> i32: failed to find function export `allocate`
```

本 crate 实现 srvpro3 要求的 ABI：

- `memory`
- `allocate(length: i32) -> i32`
- `classify_deck(pointer: i32, length: i32) -> i64`（高 32 位为输出长度，低 32 位为输出指针）
- `release(pointer: i32, length: i32)`
- `_initialize()`

输入为 srvpro3 的 `{main,extra,side}` 卡组 JSON，输出仅 `{"id": "...", "name": "..."}`。

## 为什么需要 mentions.rs

srvpro3 只传 `code / alias / setcode / ...`，不传卡名和效果文本。主分类器能从 `texts.desc` 的 `「...」`/`『...』` 中识别“卡名记述”系列，适配器看不到这些文本，因此：

1. `gen_mentions.py` 从本地 `cards.cdb`、`expansions/*.cdb`、`data/custom_宵服卡包.cdb`、`data/extra/MengKa.cdb` 和 `manual_cards.json` 预计算每张卡的 `「...」` 引用，生成 `src/mentions.rs`（14,209 张卡）。
2. 运行时用卡号二分查表，把 `setcode` 名称和 mention 名称一起作为系列候选。
3. 按“不同卡种数 ≥ 5”判定合格系列；名称互相包含的父子字段只保留数量更多者；合格系列按张数权重只保留前二；剩余怪兽再按种族/属性补「龙族均」「暗属性均」「暗龙均」这类均系列。

这是萌卡官方 `.deckdef` 思路的自动化快照：官方靠人工维护 `set card:` 例外表；这里靠生成器从本地卡池生成，后续可以再加人工覆盖表。

## 重新生成与编译

```powershell
# 在 deck-pie/srvpro3-adapter 目录
C:\Users\asus\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe gen_mentions.py
C:\Users\asus\.cargo\bin\cargo.exe build --target wasm32-unknown-unknown --release
Copy-Item target\wasm32-unknown-unknown\release\srvpro3_adapter.wasm .\srvpro3-adapter.wasm -Force
```

然后把 srvpro3 `config.toml` 的 `[cards] wasm` 指向本目录的 `srvpro3-adapter.wasm`，重启 srvpro3。

## 验证

- 合成 ABI 用例：`node _adapter_test.mjs`
- 真实卡组：`node _deck_test.mjs "D:\MyCardLibrary\ygopro\deck\宵服\妖崔.ydk"`
- srvpro3 WebUI：`http://127.0.0.1:8080/home/wasm`，登录后提交 YDK。

实测（当前 497,865B 适配器，前二 + 均系列）：

- `deck\宵服\妖崔.ydk` → `鲜红脚跟的芭万·希 自奏圣乐`
- `deck\宵服\水仪式.ydk` → `凝冰海龙 水魔法师均`

## 限制

- 适配器只能使用卡号/setcode/预计算 mention 表，不能实时读取新的效果文本；新增或改写的卡需要重新运行 `gen_mentions.py` 并编译。
- 与主分类器（能读 desc）在 81 个默认卡组对拍时大部分 label 一致；差异主要来自 mention 快照边界、均系列归属以及前二权重排序。需要完全对齐官方口径时，应在 mention 表上增加人工 `set card:` 覆盖，而不是修改 srvpro3 协议。
