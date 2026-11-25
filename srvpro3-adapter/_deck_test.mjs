import fs from 'node:fs';

const deckPath = process.argv[2] || 'D:/MyCardLibrary/ygopro/deck/宵服/妖崔.ydk';
const sections = { main: [], extra: [], side: [] };
let current = null;
for (const raw of fs.readFileSync(deckPath, 'utf8').split(/\r?\n/)) {
  const line = raw.trim();
  if (line === '#main') { current = 'main'; continue; }
  if (line === '#extra') { current = 'extra'; continue; }
  if (line.startsWith('!side')) { current = 'side'; continue; }
  if (current && /^\d+$/.test(line)) sections[current].push(Number(line));
}
const ids = [...new Set([...sections.main, ...sections.extra, ...sections.side])];
const res = await fetch('http://127.0.0.1:8765/api/cards', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ ids }),
});
const data = await res.json();
const byId = new Map(data.cards.map((c) => [c.id, c]));
const toCard = (code) => {
  const c = byId.get(code);
  if (!c) return { code, missing: true };
  return {
    code,
    alias: 0,
    setcode: [...(c.setcodes || []), 0, 0, 0, 0].slice(0, 16),
    card_type: c.type || 0,
    level: c.level || 0,
    attribute: c.attribute || 0,
    race: c.race || 0,
    attack: c.atk || 0,
    defense: c.def || 0,
    lscale: 0,
    rscale: 0,
    link_marker: 0,
    ot: 0,
    category: 0,
  };
};
const payload = {
  main: sections.main.map(toCard),
  extra: sections.extra.map(toCard),
  side: sections.side.map(toCard),
};

const bytes = fs.readFileSync(new URL('./srvpro3-adapter.wasm', import.meta.url));
const { instance } = await WebAssembly.instantiate(bytes, {});
const e = instance.exports;
const input = Buffer.from(JSON.stringify(payload));
const ptr = e.allocate(input.length);
new Uint8Array(e.memory.buffer).set(input, ptr);
const packed = e.classify_deck(ptr, input.length);
const outPtr = Number(packed & 0xffffffffn);
const outLen = Number(packed >> 32n);
const output = Buffer.from(new Uint8Array(e.memory.buffer).slice(outPtr, outPtr + outLen)).toString('utf8');
console.log({ deck: deckPath, inputCards: payload.main.length + payload.extra.length + payload.side.length, missing: data.missing.length, output: JSON.parse(output) });
