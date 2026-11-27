#![allow(static_mut_refs)]

mod mentions;
mod setnames;

use std::alloc::{alloc, dealloc, Layout};
use std::collections::{BTreeMap, BTreeSet};
use std::slice;

const THRESHOLD: u32 = 5;

#[derive(Clone, Debug)]
struct Candidate {
    name: String,
    members: BTreeSet<u32>,
    copies: u32,
    cards: u32,
}

#[derive(Clone, Copy, Debug, Default)]
struct CardMeta {
    ctype: u32,
    race: u32,
    attribute: u32,
}

fn map_name(code: u16) -> Option<&'static str> {
    setnames::SETNAMES
        .binary_search_by_key(&code, |(key, _)| *key)
        .ok()
        .map(|index| setnames::SETNAMES[index].1)
}

/// srvpro3 does not send names or effect text.  This is a snapshot of the
/// ``「...」`` references in the local card DB, keyed by card passcode, so a
/// mention-based series can still be counted from the code alone.
fn mentions_for(code: u32) -> &'static [&'static str] {
    mentions::MENTIONS
        .binary_search_by_key(&code, |(key, _)| *key)
        .ok()
        .map(|index| mentions::MENTIONS[index].1)
        .unwrap_or(&[])
}

fn clean_name(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn norm_name(value: &str) -> String {
    value
        .chars()
        .filter(|c| {
            !c.is_whitespace()
                && !matches!(
                    c,
                    '·' | '・' | '-' | '—' | '_' | '/' | '\\' | '（' | '）' | '(' | ')'
                        | '[' | ']' | '【' | '】' | '「' | '」' | '『' | '』'
                )
        })
        .flat_map(|c| c.to_lowercase())
        .collect()
}

fn is_generic(name: &str) -> bool {
    const GENERIC: &[&str] = &[
        "融合", "同调", "超量", "连接", "仪式", "灵摆", "怪兽", "魔法", "陷阱", "效果",
        "通常", "特殊召唤", "召唤", "反转", "灵魂", "同盟", "二重", "调整", "衍生物",
        "卡片", "卡", "自己", "对方", "双方", "玩家", "决斗", "墓地", "卡组", "手卡",
        "场上", "除外", "破坏", "解放", "抽卡", "回合", "阶段", "攻击", "守备", "表示",
        "对象", "发动", "处理", "回到", "送去", "加入", "选择", "数量", "攻击力",
        "守备力", "等级", "阶级", "属性", "种族", "名字", "卡名", "一次", "这张卡",
        "那个", "这个", "以下", "场合", "才能", "伤害", "回复", "支付", "生命分",
        "基本分", "融合召唤", "仪式召唤", "同调召唤", "超量召唤", "连接召唤", "灵摆召唤",
        "No.", "No", "编号", "系列", "字段",
    ];
    GENERIC.contains(&name)
        || name.ends_with("衍生物")
        || name.ends_with("トークン")
        || name.ends_with("Token")
}

fn is_subfield(a: &str, b: &str) -> bool {
    let na = norm_name(a);
    let nb = norm_name(b);
    if na == nb || na.chars().count() < 2 || nb.chars().count() < 2 {
        return false;
    }
    na.contains(&nb) || nb.contains(&na)
}

fn classify(text: &str) -> String {
    let Some(root) = Parser::new(text).parse() else {
        return output_json("unclassified", "未分类");
    };
    let Some(object) = root.object() else {
        return output_json("unclassified", "未分类");
    };

    let mut usage: BTreeMap<u32, u32> = BTreeMap::new();
    let mut meta: BTreeMap<u32, CardMeta> = BTreeMap::new();
    let mut raw: BTreeMap<String, Candidate> = BTreeMap::new();

    for section in ["main", "extra", "side"] {
        let Some(list) = lookup(object, section).and_then(Json::array) else {
            continue;
        };
        for card in list {
            let Some(fields) = card.object() else {
                continue;
            };
            if matches!(lookup(fields, "missing"), Some(Json::Bool(true))) {
                continue;
            }
            let code = match lookup(fields, "code").and_then(Json::number) {
                Some(value) if value > 0 => value as u32,
                _ => continue,
            };
            *usage.entry(code).or_insert(0) += 1;
            meta.entry(code).or_insert(CardMeta {
                ctype: lookup(fields, "card_type")
                    .and_then(Json::number)
                    .unwrap_or(0)
                    .max(0) as u32,
                race: lookup(fields, "race")
                    .and_then(Json::number)
                    .unwrap_or(0)
                    .max(0) as u32,
                attribute: lookup(fields, "attribute")
                    .and_then(Json::number)
                    .unwrap_or(0)
                    .max(0) as u32,
            });
            let mut names: Vec<String> = Vec::new();
            if let Some(setcodes) = lookup(fields, "setcode").and_then(Json::array) {
                for value in setcodes {
                    let Some(setcode) = value.number() else {
                        continue;
                    };
                    if setcode <= 0 || setcode > u16::MAX as i64 {
                        continue;
                    }
                    if let Some(name) = map_name(setcode as u16) {
                        names.push(clean_name(name));
                    }
                }
            }
            for name in mentions_for(code) {
                names.push(clean_name(name));
            }
            for name in names {
                if name.is_empty() || is_generic(&name) {
                    continue;
                }
                let key = norm_name(&name);
                if key.is_empty() {
                    continue;
                }
                let candidate = raw
                    .entry(key)
                    .or_insert_with(|| Candidate {
                        name: name.clone(),
                        members: BTreeSet::new(),
                        copies: 0,
                        cards: 0,
                    });
                candidate.members.insert(code);
            }
        }
    }

    let mut candidates: Vec<Candidate> = raw
        .into_values()
        .filter(|item| item.members.len() >= 2)
        .map(|mut item| {
            item.cards = item.members.len() as u32;
            item.copies = item
                .members
                .iter()
                .map(|code| usage.get(code).copied().unwrap_or(0))
                .sum();
            item
        })
        .filter(|item| item.members.len() >= THRESHOLD as usize)
        .collect();

    // Count distinct cards first: repeated copies must not turn a small
    // engine into a "series" (the same rule as the main classifier's cards
    // metric).  Copies only break ties.
    candidates.sort_by(|a, b| {
        b.copies
            .cmp(&a.copies)
            .then_with(|| b.cards.cmp(&a.cards))
            .then_with(|| b.name.chars().count().cmp(&a.name.chars().count()))
            .then_with(|| a.name.cmp(&b.name))
    });

    let mut winners: Vec<Candidate> = Vec::new();
    for candidate in candidates {
        if winners
            .iter()
            .any(|winner| is_subfield(&winner.name, &candidate.name))
        {
            continue;
        }
        winners.push(candidate);
    }

    let mut selected: Vec<Candidate> = winners.iter().take(2).cloned().collect();
    let covered: BTreeSet<u32> = winners
        .iter()
        .flat_map(|item| item.members.iter().copied())
        .collect();
    if selected.len() < 2 {
        if let Some(uniform) = detect_uniform(&usage, &meta, &covered, THRESHOLD as usize) {
            selected.push(uniform);
        }
    }

    if selected.is_empty() {
        return output_json("unclassified", "未分类");
    }

    let label = selected
        .iter()
        .map(|item| item.name.as_str())
        .collect::<Vec<_>>()
        .join(" ");
    let mut name = format!("{label}卡组");
    if name.chars().count() > 100 {
        name = name.chars().take(99).collect::<String>() + "…";
    }
    let mut id = label;
    if id.len() > 128 {
        id = id.chars().take(127).collect::<String>();
    }
    if id.is_empty() {
        id = "unclassified".to_string();
    }
    output_json(&id, &name)
}

fn detect_uniform(
    usage: &BTreeMap<u32, u32>,
    meta: &BTreeMap<u32, CardMeta>,
    covered: &BTreeSet<u32>,
    threshold: usize,
) -> Option<Candidate> {
    let mut races: BTreeMap<u32, BTreeSet<u32>> = BTreeMap::new();
    let mut attrs: BTreeMap<u32, BTreeSet<u32>> = BTreeMap::new();
    let mut combos: BTreeMap<(u32, u32), BTreeSet<u32>> = BTreeMap::new();

    for (id, _) in usage.iter() {
        if covered.contains(id) {
            continue;
        }
        let Some(card) = meta.get(id) else {
            continue;
        };
        if card.ctype & 0x1 == 0 {
            continue;
        }
        if race_label(card.race).is_none() || attribute_label(card.attribute).is_none() {
            continue;
        }
        races.entry(card.race).or_default().insert(*id);
        attrs.entry(card.attribute).or_default().insert(*id);
        combos
            .entry((card.race, card.attribute))
            .or_default()
            .insert(*id);
    }

    let weight = |members: &BTreeSet<u32>| -> (usize, u32) {
        (
            members.len(),
            members
                .iter()
                .map(|id| usage.get(id).copied().unwrap_or(0))
                .sum(),
        )
    };

    let best_combo = combos
        .iter()
        .filter(|(_, members)| members.len() >= threshold)
        .max_by_key(|(_, members)| weight(members));
    if let Some(((race, attribute), members)) = best_combo {
        let attribute_name = attribute_label(*attribute).unwrap_or("");
        let race_name = race_label(*race).unwrap_or("");
        let name = if attribute_name == race_name {
            format!("{}族均", race_name)
        } else {
            format!("{}{}均", attribute_name, race_name)
        };
        let (_, copies) = weight(members);
        return Some(Candidate {
            name,
            members: members.clone(),
            copies,
            cards: members.len() as u32,
        });
    }

    let best_race = races
        .iter()
        .filter(|(_, members)| members.len() >= threshold)
        .max_by_key(|(_, members)| weight(members));
    let best_attr = attrs
        .iter()
        .filter(|(_, members)| members.len() >= threshold)
        .max_by_key(|(_, members)| weight(members));

    let pick_race = match (best_race, best_attr) {
        (Some((_, rm)), Some((_, am))) => weight(rm) >= weight(am),
        (Some(_), None) => true,
        _ => false,
    };
    if pick_race {
        let (race, members) = best_race?;
        let (_, copies) = weight(members);
        return Some(Candidate {
            name: format!("{}族均", race_label(*race)?),
            members: members.clone(),
            copies,
            cards: members.len() as u32,
        });
    }
    let (attribute, members) = best_attr?;
    let (_, copies) = weight(members);
    Some(Candidate {
        name: format!("{}属性均", attribute_label(*attribute)?),
        members: members.clone(),
        copies,
        cards: members.len() as u32,
    })
}

fn attribute_label(value: u32) -> Option<&'static str> {
    match value {
        0x01 => Some("地"),
        0x02 => Some("水"),
        0x04 => Some("炎"),
        0x08 => Some("风"),
        0x10 => Some("光"),
        0x20 => Some("暗"),
        0x40 => Some("神"),
        _ => None,
    }
}

fn race_label(value: u32) -> Option<&'static str> {
    match value {
        0x1 => Some("战士"),
        0x2 => Some("魔法师"),
        0x4 => Some("天使"),
        0x8 => Some("恶魔"),
        0x10 => Some("不死"),
        0x20 => Some("机械"),
        0x40 => Some("水"),
        0x80 => Some("炎"),
        0x100 => Some("岩石"),
        0x200 => Some("鸟兽"),
        0x400 => Some("植物"),
        0x800 => Some("昆虫"),
        0x1000 => Some("雷"),
        0x2000 => Some("龙"),
        0x4000 => Some("兽"),
        0x8000 => Some("兽战士"),
        0x10000 => Some("恐龙"),
        0x20000 => Some("鱼"),
        0x40000 => Some("海龙"),
        0x80000 => Some("爬虫类"),
        0x100000 => Some("念动力"),
        0x200000 => Some("幻神兽"),
        0x400000 => Some("创造神"),
        0x800000 => Some("幻龙"),
        0x1000000 => Some("电子界"),
        0x2000000 => Some("幻想魔"),
        _ => None,
    }
}

fn output_json(id: &str, name: &str) -> String {
    format!("{{\"id\":{},\"name\":{}}}", json_string(id), json_string(name))
}

fn json_string(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for c in value.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            _ => out.push(c),
        }
    }
    out.push('"');
    out
}

#[no_mangle]
pub extern "C" fn allocate(length: i32) -> i32 {
    if length <= 0 {
        return 0;
    }
    let layout = match Layout::from_size_align(length as usize, 1) {
        Ok(layout) => layout,
        Err(_) => return 0,
    };
    let ptr = unsafe { alloc(layout) };
    if ptr.is_null() {
        0
    } else {
        ptr as i32
    }
}

#[no_mangle]
pub extern "C" fn release(pointer: i32, length: i32) {
    if pointer == 0 || length <= 0 {
        return;
    }
    let layout = match Layout::from_size_align(length as usize, 1) {
        Ok(layout) => layout,
        Err(_) => return,
    };
    unsafe { dealloc(pointer as *mut u8, layout) };
}

#[no_mangle]
pub extern "C" fn classify_deck(pointer: i32, length: i32) -> i64 {
    if pointer == 0 || length <= 0 || length > 4 * 1024 * 1024 {
        return 0;
    }
    let input = unsafe { slice::from_raw_parts(pointer as *const u8, length as usize) };
    let text = String::from_utf8_lossy(input);
    let output = classify(&text);
    let out_ptr = allocate(output.len() as i32);
    if out_ptr == 0 {
        return 0;
    }
    unsafe {
        std::ptr::copy_nonoverlapping(output.as_ptr(), out_ptr as *mut u8, output.len());
    }
    ((output.len() as i64) << 32) | (out_ptr as u32 as i64)
}

#[no_mangle]
pub extern "C" fn _initialize() {}

// ---------------------------------------------------------------------------
// minimal JSON parser (no dependencies)
// ---------------------------------------------------------------------------

#[derive(Debug)]
enum Json {
    Null,
    Bool(bool),
    Number(i64),
    String(String),
    Array(Vec<Json>),
    Object(Vec<(String, Json)>),
}

impl Json {
    fn object(&self) -> Option<&[(String, Json)]> {
        match self {
            Json::Object(value) => Some(value),
            _ => None,
        }
    }
    fn array(&self) -> Option<&[Json]> {
        match self {
            Json::Array(value) => Some(value),
            _ => None,
        }
    }
    fn number(&self) -> Option<i64> {
        match self {
            Json::Number(value) => Some(*value),
            _ => None,
        }
    }
}

fn lookup<'a>(object: &'a [(String, Json)], key: &str) -> Option<&'a Json> {
    object.iter().find(|(name, _)| name == key).map(|(_, value)| value)
}

struct Parser<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> Parser<'a> {
    fn new(text: &'a str) -> Self {
        Self {
            bytes: text.as_bytes(),
            pos: 0,
        }
    }

    fn parse(mut self) -> Option<Json> {
        self.ws();
        let value = self.value()?;
        self.ws();
        if self.pos == self.bytes.len() {
            Some(value)
        } else {
            None
        }
    }

    fn ws(&mut self) {
        while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_whitespace() {
            self.pos += 1;
        }
    }

    fn value(&mut self) -> Option<Json> {
        self.ws();
        let byte = *self.bytes.get(self.pos)?;
        match byte {
            b'{' => self.object_value(),
            b'[' => self.array_value(),
            b'"' => self.string_value().map(Json::String),
            b't' => {
                self.keyword(b"true")?;
                Some(Json::Bool(true))
            }
            b'f' => {
                self.keyword(b"false")?;
                Some(Json::Bool(false))
            }
            b'n' => {
                self.keyword(b"null")?;
                Some(Json::Null)
            }
            b'-' | b'0'..=b'9' => self.number_value(),
            _ => None,
        }
    }

    fn keyword(&mut self, word: &[u8]) -> Option<()> {
        if self.bytes.get(self.pos..self.pos + word.len())? == word {
            self.pos += word.len();
            Some(())
        } else {
            None
        }
    }

    fn number_value(&mut self) -> Option<Json> {
        let start = self.pos;
        if self.bytes.get(self.pos) == Some(&b'-') {
            self.pos += 1;
        }
        while matches!(self.bytes.get(self.pos), Some(b'0'..=b'9')) {
            self.pos += 1;
        }
        let text = std::str::from_utf8(&self.bytes[start..self.pos]).ok()?;
        let value = text.parse::<i64>().ok()?;
        Some(Json::Number(value))
    }

    fn string_value(&mut self) -> Option<String> {
        if self.bytes.get(self.pos) != Some(&b'"') {
            return None;
        }
        self.pos += 1;
        let mut out = String::new();
        loop {
            let byte = *self.bytes.get(self.pos)?;
            self.pos += 1;
            match byte {
                b'"' => return Some(out),
                b'\\' => {
                    let escape = *self.bytes.get(self.pos)?;
                    self.pos += 1;
                    match escape {
                        b'"' => out.push('"'),
                        b'\\' => out.push('\\'),
                        b'/' => out.push('/'),
                        b'b' => out.push('\u{8}'),
                        b'f' => out.push('\u{c}'),
                        b'n' => out.push('\n'),
                        b'r' => out.push('\r'),
                        b't' => out.push('\t'),
                        b'u' => {
                            let hex = std::str::from_utf8(
                                self.bytes.get(self.pos..self.pos + 4)?,
                            )
                            .ok()?;
                            self.pos += 4;
                            let code = u32::from_str_radix(hex, 16).ok()?;
                            out.push(std::char::from_u32(code)?);
                        }
                        _ => return None,
                    }
                }
                _ => {
                    // UTF-8 continuation bytes are copied bytewise, preserving the text.
                    out.push(byte as char);
                }
            }
        }
    }

    fn array_value(&mut self) -> Option<Json> {
        self.pos += 1;
        let mut values = Vec::new();
        self.ws();
        if self.bytes.get(self.pos) == Some(&b']') {
            self.pos += 1;
            return Some(Json::Array(values));
        }
        loop {
            values.push(self.value()?);
            self.ws();
            match self.bytes.get(self.pos) {
                Some(b',') => {
                    self.pos += 1;
                    self.ws();
                }
                Some(b']') => {
                    self.pos += 1;
                    return Some(Json::Array(values));
                }
                _ => return None,
            }
        }
    }

    fn object_value(&mut self) -> Option<Json> {
        self.pos += 1;
        let mut values = Vec::new();
        self.ws();
        if self.bytes.get(self.pos) == Some(&b'}') {
            self.pos += 1;
            return Some(Json::Object(values));
        }
        loop {
            let key = self.string_value()?;
            self.ws();
            if self.bytes.get(self.pos) != Some(&b':') {
                return None;
            }
            self.pos += 1;
            let value = self.value()?;
            values.push((key, value));
            self.ws();
            match self.bytes.get(self.pos) {
                Some(b',') => {
                    self.pos += 1;
                    self.ws();
                }
                Some(b'}') => {
                    self.pos += 1;
                    return Some(Json::Object(values));
                }
                _ => return None,
            }
        }
    }
}

// Build-time lookup helper for documents whose object keys are read often.
impl Json {
    fn get(&self, key: &str) -> Option<&Json> {
        lookup(self.object()?, key)
    }
}
