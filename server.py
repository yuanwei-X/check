#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Standalone deck-pie server.

Loads cards.cdb + expansion cdb files + optional data/extra cards, serves the
static web UI, and exposes small JSON endpoints used by the browser.  Only the
Python standard library is required.

    python server.py                 # http://127.0.0.1:8765
    python server.py --port 9000
    python server.py --decks ../pack # scan another directory
    python server.py --all           # scan every .ydk under --root
"""

from __future__ import annotations

import argparse
import base64
import json
import mimetypes
import os
import re
import sqlite3
import sys
import zipfile
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

BASE = Path(__file__).resolve().parent
WEB_DIR = BASE / "web"
DATA_DIR = BASE / "data"
EXTRA_DIR = DATA_DIR / "extra"
CUSTOM_CDB_NAME = "custom_宵服卡包.cdb"

mimetypes.add_type("application/wasm", ".wasm")
mimetypes.add_type("text/javascript", ".js")
mimetypes.add_type("text/css", ".css")


# --------------------------------------------------------------------------- #
# card database
# --------------------------------------------------------------------------- #
def _setcodes(value: int) -> list[int]:
    """The cdb setcode is four packed 16-bit archetype/series fields."""
    out: list[int] = []
    for shift in (0, 16, 32, 48):
        code = (int(value or 0) >> shift) & 0xFFFF
        if code and code not in out:
            out.append(code)
    return out


def load_cdb(path: Path) -> dict[int, dict]:
    con = sqlite3.connect(str(path))
    try:
        rows = con.execute(
            "select t.id, t.name, t.desc, d.setcode, d.type, d.atk, d.def, "
            "d.level, d.race, d.attribute "
            "from texts t left join datas d on d.id = t.id"
        ).fetchall()
    finally:
        con.close()

    cards: dict[int, dict] = {}
    for cid, name, desc, setcode, ctype, atk, dfn, level, race, attr in rows:
        cards[int(cid)] = {
            "id": int(cid),
            "name": name or f"#{cid}",
            "desc": (desc or "").replace("\r\n", "\n").replace("\r", "\n").strip(),
            "setcodes": _setcodes(setcode or 0),
            "type": int(ctype or 0),
            "atk": atk,
            "def": dfn,
            # Pendulum cards store the scales in the high bytes of `level`.
            "level": int(level or 0) & 0xFF,
            "race": int(race or 0),
            "attribute": int(attr or 0),
        }
    return cards


def _extract_custom_cdb(root: Path) -> Path | None:
    ypk = root / "expansions" / "宵服卡包.ypk"
    target = DATA_DIR / CUSTOM_CDB_NAME
    if target.exists():
        return target
    if not ypk.exists():
        return None
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    try:
        with zipfile.ZipFile(ypk) as z:
            for name in z.namelist():
                if name.lower().endswith(".cdb"):
                    target.write_bytes(z.read(name))
                    print(f"[db] extracted {name} -> {target}")
                    return target
    except (OSError, zipfile.BadZipFile) as exc:
        print(f"[warn] cannot read {ypk}: {exc}", file=sys.stderr)
    return None


def _load_manual_cards(path: Path) -> dict[int, dict]:
    """Optional hand-curated cards for packages that only ship pics/Lua."""
    if not path.exists():
        return {}
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        print(f"[warn] cannot read {path}: {exc}", file=sys.stderr)
        return {}
    rows = payload.get("cards") if isinstance(payload, dict) else payload
    if not isinstance(rows, list):
        print(f"[warn] {path}: expected a cards array", file=sys.stderr)
        return {}
    cards: dict[int, dict] = {}
    for row in rows:
        if not isinstance(row, dict):
            continue
        try:
            cid = int(row["id"])
        except (KeyError, TypeError, ValueError):
            continue
        name = str(row.get("name") or f"#{cid}").strip()
        setcodes = []
        for value in row.get("setcodes") or []:
            try:
                code = int(value)
            except (TypeError, ValueError):
                continue
            if 0 < code <= 0xFFFF and code not in setcodes:
                setcodes.append(code)
        cards[cid] = {
            "id": cid,
            "name": name or f"#{cid}",
            "desc": str(row.get("desc") or "").replace("\r\n", "\n").replace("\r", "\n").strip(),
            "setcodes": setcodes,
            "type": int(row.get("type") or 0),
            "atk": row.get("atk"),
            "def": row.get("def"),
            "level": int(row.get("level") or 0) & 0xFF,
            "race": int(row.get("race") or 0),
            "attribute": int(row.get("attribute") or 0),
        }
    return cards


def _load_extra_data(cards: dict[int, dict], sources: list[dict]) -> None:
    """Load data/extra/*.cdb, then data/extra/manual_cards.json on top."""
    EXTRA_DIR.mkdir(parents=True, exist_ok=True)
    for path in sorted(EXTRA_DIR.glob("*.cdb")):
        db = load_cdb(path)
        for cid, card in db.items():
            cards.setdefault(cid, card)
        sources.append({"label": f"extra/{path.name}", "path": str(path), "cards": len(db)})
        print(f"[db] extra/{path.name}: {len(db)} cards")

    manual_path = EXTRA_DIR / "manual_cards.json"
    manual = _load_manual_cards(manual_path)
    if manual:
        for cid, card in manual.items():
            cards.setdefault(cid, card)
        sources.append({"label": "extra/manual_cards.json", "path": str(manual_path), "cards": len(manual)})
        print(f"[db] extra/manual_cards.json: {len(manual)} cards")


def build_card_db(root: Path) -> tuple[dict[int, dict], list[dict]]:
    """Merge base + test-release + test-update(override) + custom(override) + extra."""
    cards: dict[int, dict] = {}
    sources: list[dict] = []

    def add(path: Path, label: str, override: bool) -> None:
        if not path.exists():
            print(f"[warn] missing {path}", file=sys.stderr)
            return
        db = load_cdb(path)
        if override:
            cards.update(db)
        else:
            for cid, card in db.items():
                cards.setdefault(cid, card)
        sources.append({"label": label, "path": str(path), "cards": len(db)})
        print(f"[db] {label}: {len(db)} cards")

    add(root / "cards.cdb", "cards.cdb", False)
    add(root / "expansions" / "test-release.cdb", "test-release.cdb", False)
    add(root / "expansions" / "test-update.cdb", "test-update.cdb", True)

    custom = _extract_custom_cdb(root)
    if custom:
        add(custom, "宵服卡包.cdb (from .ypk)", True)

    _load_extra_data(cards, sources)

    return cards, sources


def _parse_setname_file(lines, names: dict[int, str]) -> None:
    for raw in lines:
        line = raw.strip()
        if not line.startswith("!setname"):
            continue
        rest = line[len("!setname") :].strip()
        parts = rest.split(None, 1)
        if len(parts) < 2:
            continue
        try:
            code = int(parts[0], 16)
        except ValueError:
            continue
        name = parts[1].split("\t", 1)[0].strip()
        if name:
            names[code] = name


def load_setnames(root: Path) -> dict[int, str]:
    names: dict[int, str] = {}
    for path in (root / "strings.conf", root / "expansions" / "strings.conf"):
        if path.exists():
            _parse_setname_file(path.read_text(encoding="utf-8", errors="replace").splitlines(), names)
    ypk = root / "expansions" / "宵服卡包.ypk"
    if ypk.exists():
        try:
            with zipfile.ZipFile(ypk) as z:
                for name in z.namelist():
                    if name.lower().endswith("strings.conf"):
                        text = z.read(name).decode("utf-8", errors="replace")
                        _parse_setname_file(text.splitlines(), names)
                        break
        except (OSError, zipfile.BadZipFile):
            pass
    if EXTRA_DIR.exists():
        for path in sorted(EXTRA_DIR.glob("*.conf")):
            try:
                _parse_setname_file(
                    path.read_text(encoding="utf-8", errors="replace").splitlines(), names
                )
            except OSError:
                pass
    return names


# --------------------------------------------------------------------------- #
# ydk / deck scanning
# --------------------------------------------------------------------------- #
def parse_ydk(path: Path) -> dict[str, list[int]]:
    section = "main"
    out: dict[str, list[int]] = {"main": [], "extra": [], "side": []}
    for raw in path.read_text(encoding="utf-8", errors="replace").splitlines():
        s = raw.strip()
        if not s:
            continue
        low = s.lower()
        if low.startswith("#main"):
            section = "main"
            continue
        if low.startswith("#extra"):
            section = "extra"
            continue
        if low.startswith("!side"):
            section = "side"
            continue
        if s[0] in "#!":
            continue
        if s.isdigit():
            out[section].append(int(s))
    return out


def scan_decks(root: Path, decks_dir: Path) -> list[dict]:
    files: list[Path] = []
    if decks_dir.is_file() and decks_dir.suffix.lower() == ".ydk":
        files = [decks_dir]
    elif decks_dir.is_dir():
        skip = {"_dsh_tools", "deck_export", "deck-pie", ".git", "__pycache__"}
        for dirpath, dirnames, filenames in os.walk(decks_dir):
            dirnames[:] = [d for d in dirnames if d not in skip and not d.startswith(".")]
            for fn in filenames:
                if fn.lower().endswith(".ydk"):
                    files.append(Path(dirpath) / fn)
    files.sort(key=lambda p: str(p).lower())

    decks: list[dict] = []
    for path in files:
        try:
            deck = parse_ydk(path)
        except OSError as exc:
            print(f"[warn] cannot read {path}: {exc}", file=sys.stderr)
            continue
        rel = path.relative_to(root) if path.is_relative_to(root) else path
        deck_id = str(rel).replace("\\", "/")
        decks.append(
            {
                "id": deck_id,
                "name": path.stem,
                "main": deck["main"],
                "extra": deck["extra"],
                "side": deck["side"],
                "total": len(deck["main"]) + len(deck["extra"]) + len(deck["side"]),
            }
        )
    return decks


# --------------------------------------------------------------------------- #
# deck-type classification (Python mirror of core/src/lib.rs)
# --------------------------------------------------------------------------- #
_MENTION_PAIRS = {'「': '」', '『': '』'}

_GENERIC_NAMES = {
    '融合', '同调', '超量', '连接', '仪式', '灵摆', '怪兽', '魔法', '陷阱', '效果',
    '通常', '特殊召唤', '召唤', '反转', '灵魂', '同盟', '二重', '调整', '衍生物',
    '卡片', '卡', '自己', '对方', '双方', '玩家', '决斗', '墓地', '卡组', '手卡',
    '场上', '除外', '破坏', '解放', '抽卡', '回合', '阶段', '攻击', '守备', '表示',
    '对象', '发动', '处理', '回到', '送去', '加入', '选择', '数量', '攻击力',
    '守备力', '等级', '阶级', '属性', '种族', '名字', '卡名', '一次', '这张卡',
    '那个', '这个', '以下', '场合', '才能', '伤害', '回复', '支付', '生命分',
    '基本分', '融合召唤', '仪式召唤', '同调召唤', '超量召唤', '连接召唤', '灵摆召唤',
    'No.', 'No', '编号', '系列', '字段',
}


def _clean_name(value: str) -> str:
    return ' '.join((value or '').split('\t', 1)[0].split())


def _extract_mentions(desc: str) -> list[str]:
    chars = list(desc or '')
    out: list[str] = []
    i = 0
    while i < len(chars):
        close = _MENTION_PAIRS.get(chars[i])
        if close is None:
            i += 1
            continue
        j = i + 1
        while j < len(chars) and chars[j] != close and j - i <= 40:
            j += 1
        if j < len(chars) and chars[j] == close:
            value = ''.join(chars[i + 1:j]).strip()
            if value:
                out.append(value)
            i = j + 1
        else:
            i += 1
    return sorted(set(out))


def _norm_name(value: str) -> str:
    drop = set('·・-—_/\\（）()[]【】「」『』')
    return ''.join(
        ch.lower() for ch in value
        if not ch.isspace() and ch not in drop
    )


def _is_subfield(a: str, b: str) -> bool:
    na, nb = _norm_name(a), _norm_name(b)
    if na == nb or len(na) < 2 or len(nb) < 2:
        return False
    return na in nb or nb in na


def _rank(c: dict) -> tuple[int, int]:
    return (c['copies'], len(c['members']))


def _cmp_better(a: dict, b: dict) -> int:
    ra, rb = _rank(a), _rank(b)
    if ra != rb:
        return -1 if ra > rb else 1
    la, lb = len(a['name']), len(b['name'])
    if la != lb:
        return -1 if la > lb else 1
    if a['name'] != b['name']:
        return -1 if a['name'] < b['name'] else 1
    return 0


def _cmp_series(a: dict, b: dict) -> int:
    if a['selected'] != b['selected']:
        return -1 if a['selected'] else 1
    if a['winner'] != b['winner']:
        return -1 if a['winner'] else 1
    if a['qualified'] != b['qualified']:
        return -1 if a['qualified'] else 1
    return _cmp_better(a, b)


def _find(parent: list[int], x: int) -> int:
    root = x
    while parent[root] != root:
        root = parent[root]
    cur = x
    while parent[cur] != cur:
        nxt = parent[cur]
        parent[cur] = root
        cur = nxt
    return root


def _union(parent: list[int], a: int, b: int) -> None:
    ra, rb = _find(parent, a), _find(parent, b)
    if ra != rb:
        parent[rb] = ra


def _select_winners(series: list[dict]) -> list[int]:
    from functools import cmp_to_key

    n = len(series)
    parent = list(range(n))
    for i in range(n):
        if not series[i]['qualified']:
            continue
        for j in range(i + 1, n):
            if not series[j]['qualified']:
                continue
            if _is_subfield(series[i]['name'], series[j]['name']):
                _union(parent, i, j)

    clusters: dict[int, list[int]] = {}
    for i in range(n):
        if series[i]['qualified']:
            clusters.setdefault(_find(parent, i), []).append(i)

    winners: list[int] = []
    for members in clusters.values():
        best = sorted(members, key=cmp_to_key(lambda a, b: _cmp_better(series[a], series[b])))[0]
        best_name = series[best]['name']
        for idx in members:
            if idx != best:
                series[idx]['dropped_by'] = best_name
        series[best]['winner'] = True
        winners.append(best)

    winners.sort(key=cmp_to_key(lambda a, b: _cmp_better(series[a], series[b])))
    return winners


def _attribute_label(value: int) -> str | None:
    return {
        0x01: '地', 0x02: '水', 0x04: '炎', 0x08: '风',
        0x10: '光', 0x20: '暗', 0x40: '神',
    }.get(value)


def _race_label(value: int) -> str | None:
    return {
        0x1: '战士', 0x2: '魔法师', 0x4: '天使', 0x8: '恶魔',
        0x10: '不死', 0x20: '机械', 0x40: '水', 0x80: '炎',
        0x100: '岩石', 0x200: '鸟兽', 0x400: '植物', 0x800: '昆虫',
        0x1000: '雷', 0x2000: '龙', 0x4000: '兽', 0x8000: '兽战士',
        0x10000: '恐龙', 0x20000: '鱼', 0x40000: '海龙',
        0x80000: '爬虫类', 0x100000: '念动力', 0x200000: '幻神兽',
        0x400000: '创造神', 0x800000: '幻龙', 0x1000000: '电子界',
        0x2000000: '幻想魔',
    }.get(value)


def _group_rank(members: set[int], usage: dict[int, int]) -> tuple[int, int]:
    return (len(members), sum(usage.get(cid, 0) for cid in members))


def _detect_uniform(
    usage: dict[int, int],
    cards: dict[int, dict],
    covered: set[int],
    threshold: int,
) -> dict | None:
    """Find one race/attribute uniform group among unclassified monsters."""
    races: dict[int, set[int]] = {}
    attrs: dict[int, set[int]] = {}
    combos: dict[tuple[int, int], set[int]] = {}
    for cid in usage:
        if cid in covered:
            continue
        card = cards.get(cid)
        if not card or not (card['type'] & 0x1):
            continue
        race, attr = card['race'], card['attribute']
        if not _race_label(race) or not _attribute_label(attr):
            continue
        races.setdefault(race, set()).add(cid)
        attrs.setdefault(attr, set()).add(cid)
        combos.setdefault((race, attr), set()).add(cid)

    def best(groups: dict, minimum: int):
        eligible = [
            (key, members) for key, members in groups.items()
            if len(members) >= minimum
        ]
        if not eligible:
            return None
        return max(eligible, key=lambda item: (_group_rank(item[1], usage), item[0]))

    combo = best(combos, threshold)
    if combo:
        (race, attr), members = combo
        attr_name = _attribute_label(attr) or ''
        race_name = _race_label(race) or ''
        name = f'{race_name}族均' if attr_name == race_name else f'{attr_name}{race_name}均'
        return {
            'name': name,
            'kind': 'uniform',
            'members': members,
            'explicit': set(),
            'mention': set(),
            'copies': sum(usage.get(cid, 0) for cid in members),
            'qualified': True,
            'winner': True,
            'selected': True,
            'dropped_by': None,
            'race': race,
            'attribute': attr,
        }

    race_best = best(races, threshold)
    attr_best = best(attrs, threshold)
    if race_best and attr_best:
        if _group_rank(race_best[1], usage) >= _group_rank(attr_best[1], usage):
            attr_best = None
        else:
            race_best = None
    if race_best:
        race, members = race_best
        return {
            'name': f'{_race_label(race)}族均',
            'kind': 'uniform',
            'members': members,
            'explicit': set(),
            'mention': set(),
            'copies': sum(usage.get(cid, 0) for cid in members),
            'qualified': True,
            'winner': True,
            'selected': True,
            'dropped_by': None,
            'race': race,
            'attribute': 0,
        }
    if attr_best:
        attr, members = attr_best
        return {
            'name': f'{_attribute_label(attr)}属性均',
            'kind': 'uniform',
            'members': members,
            'explicit': set(),
            'mention': set(),
            'copies': sum(usage.get(cid, 0) for cid in members),
            'qualified': True,
            'winner': True,
            'selected': True,
            'dropped_by': None,
            'race': 0,
            'attribute': attr,
        }
    return None


def _card_name(cards: dict[int, dict], cid: int) -> str:
    card = cards.get(cid)
    return card['name'] if card else ''


def classify_deck(
    deck: dict,
    cards: dict[int, dict],
    setnames: dict[int, str],
    threshold: int = 5,
    metric: str = 'cards',
) -> dict:
    """Classify one deck using only its card content.

    The threshold counts different cards ("种"), not duplicate copies. At most
    two named series are kept in the label, ordered by copy weight. When fewer
    than two are selected, unclassified monsters can add one race/attribute
    uniform group (for example `暗龙均`).
    """
    from functools import cmp_to_key

    threshold = max(1, int(threshold))
    metric = 'cards'

    usage: dict[int, int] = {}
    for cid in deck['main'] + deck['extra'] + deck['side']:
        usage[cid] = usage.get(cid, 0) + 1
    total_copies = sum(usage.values())
    total_cards = len(usage)

    candidates: dict[str, dict] = {}

    def add_candidate(name: str, cid: int, source: str) -> None:
        name = _clean_name(name)
        if not name or name in _GENERIC_NAMES:
            return
        key = _norm_name(name)
        if not key:
            return
        c = candidates.setdefault(key, {
            'name': name,
            'kind': 'named',
            'members': set(),
            'explicit': set(),
            'mention': set(),
            'copies': 0,
            'qualified': False,
            'winner': False,
            'selected': False,
            'dropped_by': None,
            'race': 0,
            'attribute': 0,
        })
        c['members'].add(cid)
        c[source].add(cid)

    for cid in usage:
        card = cards.get(cid)
        if card is None:
            continue
        for sc in card['setcodes']:
            name = setnames.get(sc)
            if name:
                add_candidate(name, cid, 'explicit')
        for mention in _extract_mentions(card['desc']):
            if len(mention) >= 2:
                add_candidate(mention, cid, 'mention')

    series = [c for c in candidates.values() if len(c['members']) >= 2]
    for c in series:
        c['copies'] = sum(usage.get(cid, 0) for cid in c['members'])
        c['qualified'] = len(c['members']) >= threshold

    winners = _select_winners(series)
    selected = winners[:2]
    for idx in winners:
        series[idx]['selected'] = idx in selected

    qualified_named = len(winners)
    uniform_added = False
    if len(selected) < 2:
        covered = set().union(*(series[idx]['members'] for idx in winners)) if winners else set()
        uniform = _detect_uniform(usage, cards, covered, threshold)
        if uniform:
            series.append(uniform)
            selected.append(len(series) - 1)
            uniform_added = True
    qualified_series = qualified_named + (1 if uniform_added else 0)

    winner_names = [series[i]['name'] for i in selected]
    label = ' '.join(winner_names) if winner_names else '未分类'
    primary = winner_names[0] if winner_names else '未分类'
    deck_type = '未分类' if not winner_names else f'{label}卡组'

    assignments: dict[int, str | None] = {}
    for cid in sorted(usage):
        best = None
        best_score = (0, 0, 0, 0, 0, 0)
        for c in sorted(series, key=lambda item: item['name']):
            if cid not in c['members']:
                continue
            score = (
                1 if c['selected'] else 0,
                1 if c['winner'] else 0,
                1 if c['qualified'] else 0,
                1 if cid in c['explicit'] else 0,
                c['copies'],
                len(c['name']),
            )
            if best is None or score > best_score:
                best = c
                best_score = score
        assignments[cid] = best['name'] if best else None

    series_sorted = sorted(series, key=cmp_to_key(_cmp_series))
    series_json = []
    for c in series_sorted:
        sources = ['attribute_race'] if c['kind'] == 'uniform' else []
        if c['kind'] != 'uniform':
            if c['explicit']:
                sources.append('setcode')
            if c['mention']:
                sources.append('mention')
        top = sorted(c['members'], key=lambda cid: (-usage.get(cid, 0), _card_name(cards, cid)))[:5]
        series_json.append({
            'name': c['name'],
            'kind': c['kind'],
            'cards': len(c['members']),
            'copies': c['copies'],
            'qualified': c['qualified'],
            'winner': c['winner'],
            'selected': c['selected'],
            'race': c['race'],
            'attribute': c['attribute'],
            'dropped_by': c['dropped_by'],
            'sources': sources,
            'explicit_cards': len(c['explicit']),
            'mention_cards': len(c['mention']),
            'top_cards': [
                {'id': cid, 'name': _card_name(cards, cid), 'copies': usage.get(cid, 0)}
                for cid in top
            ],
        })

    return {
        'id': deck['id'],
        'name': deck['name'],
        'label': label,
        'deck_type': deck_type,
        'primary': primary,
        'total_copies': total_copies,
        'total_cards': total_cards,
        'qualified_series': qualified_series,
        'selected_series': len(selected),
        'combined': winner_names,
        'series': series_json,
        'assignments': [
            {'id': cid, 'series': assignments.get(cid)}
            for cid in sorted(usage)
        ],
    }


# --------------------------------------------------------------------------- #
# HTTP
# --------------------------------------------------------------------------- #
class Handler(SimpleHTTPRequestHandler):
    cards: dict[int, dict] = {}
    setnames: dict[int, str] = {}
    decks: list[dict] = []
    deck_root: str = ""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(WEB_DIR), **kwargs)

    # -- helpers -----------------------------------------------------------
    def _json(self, payload, status: int = 200) -> None:
        body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self):
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0 or length > 32 * 1024 * 1024:
            return None
        try:
            return json.loads(self.rfile.read(length).decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            return None

    # -- routing -----------------------------------------------------------
    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path
        if path == "/api/health":
            self._json({"ok": True, "cards": len(self.cards), "decks": len(self.decks)})
            return
        if path == "/api/info":
            self._json(
                {
                    "ok": True,
                    "cards": len(self.cards),
                    "setnames": len(self.setnames),
                    "decks": len(self.decks),
                    "deckRoot": self.deck_root,
                }
            )
            return
        if path == "/api/decks":
            self._json({"ok": True, "count": len(self.decks), "decks": self.decks})
            return
        if path == "/api/cards":
            qs = parse_qs(parsed.query)
            raw = (qs.get("ids") or [""])[0]
            try:
                ids = [int(x) for x in raw.split(",") if x.strip().isdigit()]
            except ValueError:
                ids = []
            self._cards_response(ids)
            return
        super().do_GET()

    def do_POST(self):
        path = urlparse(self.path).path
        if path == "/api/classify":
            payload = self._read_json()
            if not isinstance(payload, dict):
                self._json({"ok": False, "error": "invalid JSON body"}, 400)
                return
            self._classify_response(payload)
            return
        if path != "/api/cards":
            self._json({"ok": False, "error": "not found"}, 404)
            return
        payload = self._read_json()
        if not isinstance(payload, dict):
            self._json({"ok": False, "error": "invalid JSON body"}, 400)
            return
        raw_ids = payload.get("ids")
        if not isinstance(raw_ids, list) or len(raw_ids) > 30000:
            self._json({"ok": False, "error": "ids must be an array (max 30000)"}, 400)
            return
        ids: list[int] = []
        seen: set[int] = set()
        for value in raw_ids:
            try:
                cid = int(value)
            except (TypeError, ValueError):
                continue
            if cid > 0 and cid not in seen:
                seen.add(cid)
                ids.append(cid)
        self._cards_response(ids)

    def _classify_response(self, payload: dict) -> None:
        try:
            threshold = int(payload.get("threshold", 5))
        except (TypeError, ValueError):
            threshold = 5
        threshold = max(5, min(10, threshold))
        metric = "cards"

        raw = payload.get("decks", "all")
        if raw in (None, "all", "*"):
            selected = self.decks
        elif isinstance(raw, list):
            if len(raw) > 1000:
                self._json({"ok": False, "error": "too many decks (max 1000)"}, 400)
                return
            wanted = {str(x) for x in raw}
            selected = [d for d in self.decks if d["id"] in wanted]
        else:
            self._json({"ok": False, "error": "decks must be 'all' or an array of ids"}, 400)
            return

        results = [
            classify_deck(deck, self.cards, self.setnames, threshold, metric)
            for deck in selected
        ]
        summary: dict[str, int] = {}
        for item in results:
            summary[item["label"]] = summary.get(item["label"], 0) + 1
        summary_rows = [
            {"label": label, "decks": count}
            for label, count in sorted(summary.items(), key=lambda kv: (-kv[1], kv[0]))
        ]
        self._json({
            "ok": True,
            "threshold": threshold,
            "metric": metric,
            "decks": results,
            "summary": summary_rows,
        })

    def _cards_response(self, ids: list[int]) -> None:
        cards = []
        missing = []
        used_codes: set[int] = set()
        for cid in ids:
            card = self.cards.get(cid)
            if card is None:
                missing.append(cid)
                continue
            used_codes.update(card["setcodes"])
            cards.append(
                {
                    "id": card["id"],
                    "name": card["name"],
                    "desc": card["desc"],
                    "setcodes": card["setcodes"],
                    "type": card["type"],
                    "race": card["race"],
                    "attribute": card["attribute"],
                }
            )
        names = {str(code): self.setnames[code] for code in used_codes if code in self.setnames}
        self._json({"ok": True, "cards": cards, "setnames": names, "missing": missing})

    # -- static files ------------------------------------------------------
    def end_headers(self) -> None:
        if not self.path.startswith("/api/"):
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def log_message(self, fmt: str, *args) -> None:
        if self.path.startswith("/api/"):
            sys.stderr.write("[http] %s %s\n" % (self.address_string(), fmt % args))


# --------------------------------------------------------------------------- #
# main
# --------------------------------------------------------------------------- #
def main() -> int:
    parser = argparse.ArgumentParser(description="YGO deck series pie server")
    parser.add_argument("--root", default=str(BASE.parent), help="YGOPro directory (default: parent of this folder)")
    parser.add_argument("--decks", default="", help="deck directory or .ydk file (default: <root>/deck)")
    parser.add_argument("--all", action="store_true", help="scan every .ydk under --root")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--host", default="127.0.0.1")
    args = parser.parse_args()

    root = Path(args.root).resolve()
    if not (root / "cards.cdb").exists():
        print(f"[error] cards.cdb not found under {root}", file=sys.stderr)
        return 1

    print(f"[root] {root}")
    cards, sources = build_card_db(root)
    setnames = load_setnames(root)
    print(f"[db] merged cards: {len(cards)}, setnames: {len(setnames)}")

    if args.all:
        decks_dir = root
    elif args.decks:
        decks_dir = (root / args.decks).resolve() if not Path(args.decks).is_absolute() else Path(args.decks)
    else:
        decks_dir = root / "deck"
    if not decks_dir.exists():
        print(f"[warn] deck path not found: {decks_dir}", file=sys.stderr)

    decks = scan_decks(root, decks_dir)
    print(f"[decks] {len(decks)} .ydk files from {decks_dir}")

    Handler.cards = cards
    Handler.setnames = setnames
    Handler.decks = decks
    Handler.deck_root = str(decks_dir)

    httpd = ThreadingHTTPServer((args.host, args.port), Handler)
    url = f"http://{args.host}:{args.port}/"
    print(f"[server] {url}")
    print("[server] Ctrl+C to stop")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n[server] stopped")
    finally:
        httpd.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
