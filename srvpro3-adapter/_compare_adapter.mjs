import fs from 'node:fs';

const bytes = fs.readFileSync(new URL('./srvpro3-adapter.wasm', import.meta.url));
const { instance } = await WebAssembly.instantiate(bytes, {});
const e = instance.exports;

function classify(payload) {
  const input = Buffer.from(JSON.stringify(payload));
  const ptr = e.allocate(input.length);
  new Uint8Array(e.memory.buffer).set(input, ptr);
  const packed = e.classify_deck(ptr, input.length);
  const outPtr = Number(packed & 0xffffffffn);
  const outLen = Number(packed >> 32n);
  const output = Buffer.from(new Uint8Array(e.memory.buffer).slice(outPtr, outPtr + outLen)).toString('utf8');
  e.release(ptr, input.length);
  e.release(outPtr, outLen);
  return JSON.parse(output);
}

const card = (code, c) => {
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

const decks = (await (await fetch('http://127.0.0.1:8765/api/decks')).json()).decks;
const rows = [];
for (const deck of decks) {
  const ids = [...new Set([...(deck.main || []), ...(deck.extra || []), ...(deck.side || [])])];
  const cards = await (
    await fetch('http://127.0.0.1:8765/api/cards', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids }),
    })
  ).json();
  const byId = new Map(cards.cards.map((c) => [c.id, c]));
  const payload = {
    main: (deck.main || []).map((id) => card(id, byId.get(id))),
    extra: (deck.extra || []).map((id) => card(id, byId.get(id))),
    side: (deck.side || []).map((id) => card(id, byId.get(id))),
  };
  const adapter = classify(payload);
  const full = await (
    await fetch('http://127.0.0.1:8765/api/classify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ threshold: 5, metric: 'cards', decks: [deck.id] }),
    })
  ).json();
  const expected = full.decks?.[0]?.label || '(none)';
  const actual = adapter.id === 'unclassified' ? '未分类' : adapter.id;
  rows.push({ id: deck.id, expected, actual, ok: expected === actual, missing: cards.missing?.length || 0 });
}

const bad = rows.filter((row) => !row.ok);
console.log(JSON.stringify({ total: rows.length, match: rows.length - bad.length, mismatches: bad.slice(0, 20) }, null, 2));
fs.writeFileSync(new URL('./_compare_report.json', import.meta.url), JSON.stringify(rows, null, 2));
