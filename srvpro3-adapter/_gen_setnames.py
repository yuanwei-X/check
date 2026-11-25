import json
from pathlib import Path

root = Path(r"D:\MyCardLibrary\ygopro")
paths = [root / "strings.conf", root / "expansions" / "strings.conf", root / "deck-pie" / "data" / "extra" / "MengKa.strings.conf"]
names = {}
for path in paths:
    if not path.exists():
        continue
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = line.strip()
        if not line.startswith("!setname "):
            continue
        parts = line.split(None, 2)
        if len(parts) < 3:
            continue
        try:
            code = int(parts[1], 16)
        except ValueError:
            continue
        name = parts[2].split("\t", 1)[0].strip()
        if not name or code in names:
            continue
        names[code] = name

items = sorted(names.items())
lines = ["// generated from strings.conf files", "pub static SETNAMES: &[(u16, &str)] = &["]
for code, name in items:
    if code > 0xFFFF:
        continue
    lines.append(f"    (0x{code:04x}, {json.dumps(name, ensure_ascii=False)}),")
lines.append("];")
out = Path(r"D:\MyCardLibrary\ygopro\deck-pie\srvpro3-adapter\src\setnames.rs")
out.parent.mkdir(parents=True, exist_ok=True)
out.write_text("\n".join(lines) + "\n", encoding="utf-8")
print(f"wrote {len(items)} setnames to {out}")
