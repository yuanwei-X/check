//! YGO .ydk deck-type classifier.
//!
//! The classification is based only on the cards in the deck, never on the
//! .ydk file name. A named series qualifies when at least `threshold`
//! different cards from it appear in the deck. At most the two heaviest named
//! series are kept in the label. If fewer than two named series are selected,
//! the remaining monsters can contribute one race/attribute uniform group
//! (for example `暗龙均`).
//!
//! This crate has no dependencies on purpose: it must compile for
//! wasm32-unknown-unknown without a native linker or a proc-macro host.
//!
//! Input is a tab-separated, line-oriented payload assembled by the server:
//!   T\t<threshold>\t<cards>
//!   S\t<setcode>\t<base64 name>
//!   C\t<id>\t<base64 name>\t<base64 desc>\t<setcode,setcode>\t<type>\t<race>\t<attribute>
//!   D\t<base64 id>\t<base64 name>\t<main ids>\t<extra ids>\t<side ids>
//!
//! Output is JSON. The exported ABI is:
//!   alloc(len) -> ptr
//!   dealloc(ptr, len)
//!   classify(ptr, len) -> result_len
//!   result_ptr() -> ptr
//!   result_len() -> len

#![allow(static_mut_refs)]

use std::alloc::{alloc as raw_alloc, dealloc as raw_dealloc, Layout};
use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};
use std::slice;
use std::str;

#[derive(Clone, Default)]
struct Card {
    name: String,
    desc: String,
    setcodes: Vec<u16>,
    ctype: u32,
    race: u32,
    attribute: u32,
}

impl Card {
    fn is_monster(&self) -> bool {
        self.ctype & 0x1 != 0
    }
}

#[derive(Clone, Default)]
struct Deck {
    id: String,
    name: String,
    main: Vec<u32>,
    extra: Vec<u32>,
    side: Vec<u32>,
}

#[derive(Clone)]
struct Candidate {
    name: String,
    kind: &'static str,
    members: BTreeSet<u32>,
    explicit: BTreeSet<u32>,
    mention: BTreeSet<u32>,
    copies: u32,
    qualified: bool,
    winner: bool,
    selected: bool,
    dropped_by: Option<String>,
    race: u32,
    attribute: u32,
}

impl Candidate {
    fn new(name: &str) -> Self {
        Candidate {
            name: name.to_string(),
            kind: "named",
            members: BTreeSet::new(),
            explicit: BTreeSet::new(),
            mention: BTreeSet::new(),
            copies: 0,
            qualified: false,
            winner: false,
            selected: false,
            dropped_by: None,
            race: 0,
            attribute: 0,
        }
    }

    fn cards(&self) -> usize {
        self.members.len()
    }

    fn uniform(name: &str, members: BTreeSet<u32>, copies: u32, race: u32, attribute: u32) -> Self {
        Candidate {
            name: name.to_string(),
            kind: "uniform",
            members,
            explicit: BTreeSet::new(),
            mention: BTreeSet::new(),
            copies,
            qualified: true,
            winner: true,
            selected: true,
            dropped_by: None,
            race,
            attribute,
        }
    }
}

static mut RESULT: Vec<u8> = Vec::new();

#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    if len == 0 {
        return 1 as *mut u8;
    }
    unsafe { raw_alloc(Layout::from_size_align_unchecked(len, 1)) }
}

#[no_mangle]
pub extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    if len == 0 || ptr.is_null() {
        return;
    }
    unsafe { raw_dealloc(ptr, Layout::from_size_align_unchecked(len, 1)) };
}

#[no_mangle]
pub extern "C" fn classify(ptr: *const u8, len: usize) -> usize {
    let text = if len == 0 || ptr.is_null() {
        String::new()
    } else {
        let bytes = unsafe { slice::from_raw_parts(ptr, len) };
        String::from_utf8_lossy(bytes).into_owned()
    };
    let out = run(&text);
    let bytes = out.into_bytes();
    let n = bytes.len();
    unsafe {
        RESULT = bytes;
    }
    n
}

#[no_mangle]
pub extern "C" fn result_ptr() -> *const u8 {
    unsafe { RESULT.as_ptr() }
}

#[no_mangle]
pub extern "C" fn result_len() -> usize {
    unsafe { RESULT.len() }
}

fn run(input: &str) -> String {
    let mut threshold: usize = 5;
    let mut setnames: BTreeMap<u16, String> = BTreeMap::new();
    let mut cards: BTreeMap<u32, Card> = BTreeMap::new();
    let mut decks: Vec<Deck> = Vec::new();

    for raw_line in input.lines() {
        let line = raw_line.trim_end_matches('\r');
        if line.is_empty() {
            continue;
        }
        let mut it = line.split('\t');
        let tag = match it.next() {
            Some(t) => t,
            None => continue,
        };
        match tag {
            "T" => {
                if let Some(v) = it.next() {
                    threshold = v.trim().parse::<usize>().unwrap_or(5);
                }
                // The second field is kept for wire compatibility, but the
                // classifier always counts different cards ("种").
                let _metric = it.next();
            }
            "S" => {
                let code = it
                    .next()
                    .and_then(|v| v.trim().parse::<u16>().ok())
                    .unwrap_or(0);
                let name = b64_decode(it.next().unwrap_or(""));
                if code != 0 && !name.trim().is_empty() {
                    setnames.insert(code, clean_name(&name));
                }
            }
            "C" => {
                let id = it
                    .next()
                    .and_then(|v| v.trim().parse::<u32>().ok())
                    .unwrap_or(0);
                let name = b64_decode(it.next().unwrap_or(""));
                let desc = b64_decode(it.next().unwrap_or(""));
                let setcodes = it.next().map(parse_setcodes).unwrap_or_default();
                let ctype = it
                    .next()
                    .and_then(|v| v.trim().parse::<u32>().ok())
                    .unwrap_or(0);
                let race = it
                    .next()
                    .and_then(|v| v.trim().parse::<u32>().ok())
                    .unwrap_or(0);
                let attribute = it
                    .next()
                    .and_then(|v| v.trim().parse::<u32>().ok())
                    .unwrap_or(0);
                if id != 0 {
                    cards.insert(
                        id,
                        Card {
                            name,
                            desc,
                            setcodes,
                            ctype,
                            race,
                            attribute,
                        },
                    );
                }
            }
            "D" => {
                let id = b64_decode(it.next().unwrap_or(""));
                let name = b64_decode(it.next().unwrap_or(""));
                let main = parse_ids(it.next().unwrap_or(""));
                let extra = parse_ids(it.next().unwrap_or(""));
                let side = parse_ids(it.next().unwrap_or(""));
                decks.push(Deck {
                    id,
                    name,
                    main,
                    extra,
                    side,
                });
            }
            _ => {}
        }
    }

    if threshold == 0 {
        threshold = 1;
    }

    let mut out = String::new();
    out.push_str("{\"ok\":true,\"threshold\":");
    out.push_str(&threshold.to_string());
    out.push_str(",\"metric\":\"cards\",\"decks\":[");

    let mut summary: BTreeMap<String, usize> = BTreeMap::new();

    for (di, deck) in decks.iter().enumerate() {
        if di > 0 {
            out.push(',');
        }
        let (deck_json, label) = classify_deck(deck, &cards, &setnames, threshold);
        *summary.entry(label).or_insert(0) += 1;
        out.push_str(&deck_json);
    }

    out.push_str("],\"summary\":[");
    let mut summary_rows: Vec<(String, usize)> = summary.into_iter().collect();
    summary_rows.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    for (i, (label, count)) in summary_rows.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str("{\"label\":");
        json_str(&mut out, label);
        out.push_str(",\"decks\":");
        out.push_str(&count.to_string());
        out.push('}');
    }
    out.push_str("]}");
    out
}

fn classify_deck(
    deck: &Deck,
    cards: &BTreeMap<u32, Card>,
    setnames: &BTreeMap<u16, String>,
    threshold: usize,
) -> (String, String) {
    let mut usage: BTreeMap<u32, u32> = BTreeMap::new();
    for id in deck.main.iter().chain(deck.extra.iter()).chain(deck.side.iter()) {
        *usage.entry(*id).or_insert(0) += 1;
    }
    let total_copies: u32 = usage.values().sum();
    let total_cards = usage.len();

    let mut cands: BTreeMap<String, Candidate> = BTreeMap::new();
    for (cid, _) in usage.iter() {
        let card = match cards.get(cid) {
            Some(c) => c,
            None => continue,
        };
        for sc in card.setcodes.iter() {
            let name = match setnames.get(sc) {
                Some(n) => clean_name(n),
                None => continue,
            };
            if name.is_empty() || is_generic(&name) {
                continue;
            }
            let c = cands
                .entry(norm_name(&name))
                .or_insert_with(|| Candidate::new(&name));
            c.members.insert(*cid);
            c.explicit.insert(*cid);
        }
        for m in extract_mentions(&card.desc) {
            let name = clean_name(&m);
            if name.chars().count() < 2 || is_generic(&name) {
                continue;
            }
            let c = cands
                .entry(norm_name(&name))
                .or_insert_with(|| Candidate::new(&name));
            c.members.insert(*cid);
            c.mention.insert(*cid);
        }
    }

    // A "series" needs at least two different cards. Small groups still take
    // part in card attribution, but only threshold-sized groups can decide
    // the deck type.
    let mut list: Vec<Candidate> = cands
        .into_values()
        .filter(|c| c.members.len() >= 2)
        .collect();

    for c in list.iter_mut() {
        c.copies = c
            .members
            .iter()
            .map(|id| usage.get(id).copied().unwrap_or(0))
            .sum();
        // The user-facing rule counts different cards, not duplicate copies.
        c.qualified = c.cards() >= threshold;
    }

    let winners = select_winners(&mut list);

    // Only the two heaviest named series are part of the label. All named
    // winners still take part in card attribution, so a third series can be
    // inspected without appearing in the deck type.
    let mut selected: Vec<usize> = winners.iter().take(2).copied().collect();
    for &idx in winners.iter() {
        list[idx].selected = selected.contains(&idx);
    }

    // A uniform group is only considered when there is still room for a
    // second label and only from monsters outside every named winner.
    let qualified_named = winners.len();
    if selected.len() < 2 {
        let covered: BTreeSet<u32> = winners
            .iter()
            .flat_map(|&idx| list[idx].members.iter().copied())
            .collect();
        if let Some(uniform) = detect_uniform(&usage, cards, &covered, threshold) {
            let idx = list.len();
            list.push(uniform);
            selected.push(idx);
        }
    }
    let qualified_series = qualified_named + if selected.len() > qualified_named { 1 } else { 0 };

    let winner_names: Vec<String> = selected.iter().map(|&i| list[i].name.clone()).collect();

    let label = if winner_names.is_empty() {
        "未分类".to_string()
    } else {
        winner_names.join(" ")
    };
    let primary = winner_names
        .first()
        .cloned()
        .unwrap_or_else(|| "未分类".to_string());
    let deck_type = if label == "未分类" {
        "未分类".to_string()
    } else {
        format!("{}卡组", label)
    };

    let mut assignment_name: BTreeMap<u32, String> = BTreeMap::new();
    for (cid, _) in usage.iter() {
        let mut best: Option<usize> = None;
        let mut best_score: (u8, u8, u8, u8, u32, usize) = (0, 0, 0, 0, 0, 0);
        for (i, c) in list.iter().enumerate() {
            if !c.members.contains(cid) {
                continue;
            }
            let score = (
                c.selected as u8,
                c.winner as u8,
                c.qualified as u8,
                c.explicit.contains(cid) as u8,
                c.copies,
                c.name.chars().count(),
            );
            if best.is_none() || score > best_score {
                best = Some(i);
                best_score = score;
            }
        }
        if let Some(i) = best {
            assignment_name.insert(*cid, list[i].name.clone());
        }
    }

    let mut series: Vec<&Candidate> = list.iter().collect();
    series.sort_by(|a, b| series_order(a, b));

    let mut out = String::new();
    out.push_str("{\"id\":");
    json_str(&mut out, &deck.id);
    out.push_str(",\"name\":");
    json_str(&mut out, &deck.name);
    out.push_str(",\"label\":");
    json_str(&mut out, &label);
    out.push_str(",\"deck_type\":");
    json_str(&mut out, &deck_type);
    out.push_str(",\"primary\":");
    json_str(&mut out, &primary);
    out.push_str(",\"total_copies\":");
    out.push_str(&total_copies.to_string());
    out.push_str(",\"total_cards\":");
    out.push_str(&total_cards.to_string());
    out.push_str(",\"qualified_series\":");
    out.push_str(&qualified_series.to_string());
    out.push_str(",\"selected_series\":");
    out.push_str(&selected.len().to_string());
    out.push_str(",\"combined\":[");
    for (i, name) in winner_names.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        json_str(&mut out, name);
    }
    out.push_str("],\"series\":[");
    for (i, s) in series.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str("{\"name\":");
        json_str(&mut out, &s.name);
        out.push_str(",\"kind\":");
        json_str(&mut out, s.kind);
        out.push_str(",\"cards\":");
        out.push_str(&s.cards().to_string());
        out.push_str(",\"copies\":");
        out.push_str(&s.copies.to_string());
        out.push_str(",\"qualified\":");
        out.push_str(if s.qualified { "true" } else { "false" });
        out.push_str(",\"winner\":");
        out.push_str(if s.winner { "true" } else { "false" });
        out.push_str(",\"selected\":");
        out.push_str(if s.selected { "true" } else { "false" });
        out.push_str(",\"race\":");
        out.push_str(&s.race.to_string());
        out.push_str(",\"attribute\":");
        out.push_str(&s.attribute.to_string());
        out.push_str(",\"dropped_by\":");
        match &s.dropped_by {
            Some(name) => json_str(&mut out, name),
            None => out.push_str("null"),
        }
        out.push_str(",\"sources\":[");
        if s.kind == "uniform" {
            json_str(&mut out, "attribute_race");
        } else {
            let mut src_i = 0;
            if !s.explicit.is_empty() {
                if src_i > 0 {
                    out.push(',');
                }
                json_str(&mut out, "setcode");
                src_i += 1;
            }
            if !s.mention.is_empty() {
                if src_i > 0 {
                    out.push(',');
                }
                json_str(&mut out, "mention");
            }
        }
        out.push_str("],\"explicit_cards\":");
        out.push_str(&s.explicit.len().to_string());
        out.push_str(",\"mention_cards\":");
        out.push_str(&s.mention.len().to_string());
        out.push_str(",\"top_cards\":[");

        let mut top: Vec<(u32, u32)> = s
            .members
            .iter()
            .map(|id| (*id, usage.get(id).copied().unwrap_or(0)))
            .collect();
        top.sort_by(|a, b| {
            b.1.cmp(&a.1)
                .then_with(|| card_name(cards, a.0).cmp(card_name(cards, b.0)))
        });
        for (j, (id, n)) in top.iter().take(5).enumerate() {
            if j > 0 {
                out.push(',');
            }
            out.push_str("{\"id\":");
            out.push_str(&id.to_string());
            out.push_str(",\"name\":");
            json_str(&mut out, card_name(cards, *id));
            out.push_str(",\"copies\":");
            out.push_str(&n.to_string());
            out.push('}');
        }
        out.push_str("]}");
    }
    out.push_str("],\"assignments\":[");
    for (i, cid) in usage.keys().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str("{\"id\":");
        out.push_str(&cid.to_string());
        out.push_str(",\"series\":");
        match assignment_name.get(cid) {
            Some(name) => json_str(&mut out, name),
            None => out.push_str("null"),
        }
        out.push('}');
    }
    out.push_str("]}");

    (out, label)
}

/// Keep only one member of each parent/child cluster. A larger card count wins;
/// equal counts prefer the longer (more specific) name, then the lexical name.
fn select_winners(list: &mut [Candidate]) -> Vec<usize> {
    let n = list.len();
    if n == 0 {
        return Vec::new();
    }

    let mut parent: Vec<usize> = (0..n).collect();
    for i in 0..n {
        if !list[i].qualified {
            continue;
        }
        for j in (i + 1)..n {
            if !list[j].qualified {
                continue;
            }
            if is_subfield(&list[i].name, &list[j].name) {
                union(&mut parent, i, j);
            }
        }
    }

    let mut clusters: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    for i in 0..n {
        if list[i].qualified {
            let root = find(&mut parent, i);
            clusters.entry(root).or_default().push(i);
        }
    }

    let mut winners: Vec<usize> = Vec::new();
    for members in clusters.into_values() {
        let best = members
            .iter()
            .copied()
            .max_by(|&a, &b| better(&list[a], &list[b]))
            .unwrap();
        let best_name = list[best].name.clone();
        for idx in members {
            if idx != best {
                list[idx].dropped_by = Some(best_name.clone());
            }
        }
        list[best].winner = true;
        winners.push(best);
    }

    winners.sort_by(|&a, &b| better(&list[a], &list[b]).reverse());
    winners
}

fn find(parent: &mut [usize], x: usize) -> usize {
    let mut root = x;
    while parent[root] != root {
        root = parent[root];
    }
    let mut cur = x;
    while parent[cur] != cur {
        let next = parent[cur];
        parent[cur] = root;
        cur = next;
    }
    root
}

fn union(parent: &mut [usize], a: usize, b: usize) {
    let ra = find(parent, a);
    let rb = find(parent, b);
    if ra != rb {
        parent[rb] = ra;
    }
}

fn rank(c: &Candidate) -> (u32, usize) {
    (c.copies, c.cards())
}

fn better(a: &Candidate, b: &Candidate) -> Ordering {
    rank(a)
        .cmp(&rank(b))
        .then_with(|| a.name.chars().count().cmp(&b.name.chars().count()))
        .then_with(|| b.name.cmp(&a.name))
}

fn series_order(a: &Candidate, b: &Candidate) -> Ordering {
    b.selected
        .cmp(&a.selected)
        .then_with(|| b.winner.cmp(&a.winner))
        .then_with(|| b.qualified.cmp(&a.qualified))
        .then_with(|| better(a, b).reverse())
}

fn group_rank(members: &BTreeSet<u32>, usage: &BTreeMap<u32, u32>) -> (usize, u32) {
    let copies = members
        .iter()
        .map(|id| usage.get(id).copied().unwrap_or(0))
        .sum();
    (members.len(), copies)
}

fn as_uniform(
    name: String,
    members: BTreeSet<u32>,
    usage: &BTreeMap<u32, u32>,
    race: u32,
    attribute: u32,
) -> Candidate {
    let copies = members
        .iter()
        .map(|id| usage.get(id).copied().unwrap_or(0))
        .sum();
    Candidate::uniform(&name, members, copies, race, attribute)
}

fn detect_uniform(
    usage: &BTreeMap<u32, u32>,
    cards: &BTreeMap<u32, Card>,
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
        let card = match cards.get(id) {
            Some(card) => card,
            None => continue,
        };
        if !card.is_monster() || card.race == 0 || card.attribute == 0 {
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

    let best_combo = combos
        .iter()
        .filter(|(_, members)| members.len() >= threshold)
        .max_by(|(_, a), (_, b)| group_rank(a, usage).cmp(&group_rank(b, usage)));

    if let Some((&(race, attribute), members)) = best_combo {
        let attribute_name = attribute_label(attribute).unwrap_or("");
        let race_name = race_label(race).unwrap_or("");
        let name = if attribute_name == race_name {
            format!("{}族均", race_name)
        } else {
            format!("{}{}均", attribute_name, race_name)
        };
        return Some(as_uniform(
            name,
            members.clone(),
            usage,
            race,
            attribute,
        ));
    }

    let best_race = races
        .iter()
        .filter(|(_, members)| members.len() >= threshold)
        .max_by(|(_, a), (_, b)| group_rank(a, usage).cmp(&group_rank(b, usage)));
    let best_attr = attrs
        .iter()
        .filter(|(_, members)| members.len() >= threshold)
        .max_by(|(_, a), (_, b)| group_rank(a, usage).cmp(&group_rank(b, usage)));

    let pick = match (best_race, best_attr) {
        (Some((race, race_members)), Some((attribute, attr_members))) => {
            if group_rank(race_members, usage) >= group_rank(attr_members, usage) {
                Some((true, *race, race_members.clone()))
            } else {
                Some((false, *attribute, attr_members.clone()))
            }
        }
        (Some((race, members)), None) => Some((true, *race, members.clone())),
        (None, Some((attribute, members))) => Some((false, *attribute, members.clone())),
        (None, None) => None,
    };

    let (is_race, key, members) = pick?;
    if is_race {
        Some(as_uniform(
            format!("{}族均", race_label(key)?),
            members,
            usage,
            key,
            0,
        ))
    } else {
        Some(as_uniform(
            format!("{}属性均", attribute_label(key)?),
            members,
            usage,
            0,
            key,
        ))
    }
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

fn is_subfield(a: &str, b: &str) -> bool {
    let na = norm_name(a);
    let nb = norm_name(b);
    if na == nb || na.chars().count() < 2 || nb.chars().count() < 2 {
        return false;
    }
    na.contains(&nb) || nb.contains(&na)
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

fn card_name<'a>(cards: &'a BTreeMap<u32, Card>, id: u32) -> &'a str {
    cards.get(&id).map(|c| c.name.as_str()).unwrap_or("")
}

fn parse_ids(s: &str) -> Vec<u32> {
    s.split(',')
        .filter_map(|v| v.trim().parse::<u32>().ok())
        .collect()
}

fn parse_setcodes(s: &str) -> Vec<u16> {
    s.split(',')
        .filter_map(|v| v.trim().parse::<u16>().ok())
        .filter(|v| *v != 0)
        .collect()
}

fn clean_name(s: &str) -> String {
    let first = s.split('\t').next().unwrap_or(s);
    first.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn extract_mentions(desc: &str) -> Vec<String> {
    let chars: Vec<char> = desc.chars().collect();
    let mut out: Vec<String> = Vec::new();
    let mut i = 0usize;
    while i < chars.len() {
        let close = match chars[i] {
            '「' => '」',
            '『' => '』',
            _ => {
                i += 1;
                continue;
            }
        };
        let mut j = i + 1;
        while j < chars.len() && chars[j] != close && j - i <= 40 {
            j += 1;
        }
        if j < chars.len() && chars[j] == close {
            let s: String = chars[i + 1..j].iter().collect();
            let s = s.trim().to_string();
            if !s.is_empty() {
                out.push(s);
            }
            i = j + 1;
        } else {
            i += 1;
        }
    }
    out.sort();
    out.dedup();
    out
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
}

fn json_str(out: &mut String, s: &str) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                out.push_str("\\u");
                out.push_str(&format!("{:04x}", c as u32));
            }
            _ => out.push(c),
        }
    }
    out.push('"');
}

fn b64_decode(s: &str) -> String {
    let mut out: Vec<u8> = Vec::with_capacity(s.len() * 3 / 4);
    let mut buf: u64 = 0;
    let mut bits: u32 = 0;
    for &b in s.as_bytes() {
        let v = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' => break,
            _ => continue,
        };
        buf = (buf << 6) | v as u64;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}
