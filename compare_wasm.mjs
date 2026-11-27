import fs from 'node:fs';

const BASE = process.env.DECK_PIE_BASE || 'http://127.0.0.1:8765';
const wasmPath = new URL('./web/card-pie-core.wasm', import.meta.url);
const { instance } = await WebAssembly.instantiate(fs.readFileSync(wasmPath), {});
const e = instance.exports;

const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64');

async function getJson(path, options) {
  const response = await fetch(`${BASE}${path}`, options);
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return response.json();
}

async function loadAllCards(decks) {
  const ids = [...new Set(decks.flatMap((d) => [...d.main, ...d.extra, ...d.side]))];
  const data = await getJson('/api/cards', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ids }),
  });
  return { cards: new Map(data.cards.map((c) => [String(c.id), c])), setnames: data.setnames || {} };
}

function runWasm(deck, cards, setnames, threshold = 5, metric = 'cards') {
  const used = new Set([...deck.main, ...deck.extra, ...deck.side].map(String));
  const codeSet = new Set();
  for (const id of used) {
    const card = cards.get(id);
    if (card) for (const code of card.setcodes || []) codeSet.add(String(code));
  }
  const lines = [`T\t${threshold}\t${metric}`];
  for (const code of [...codeSet].sort((a, b) => Number(a) - Number(b))) {
    if (setnames[code] != null) lines.push(`S\t${code}\t${b64(setnames[code])}`);
  }
  for (const id of used) {
    const card = cards.get(id);
    if (!card) continue;
    lines.push(
      `C\t${card.id}\t${b64(card.name)}\t${b64(card.desc || '')}\t${(card.setcodes || []).join(',')}\t${card.type}\t${card.race || 0}\t${card.attribute || 0}`,
    );
  }
  lines.push(
    `D\t${b64(deck.id)}\t${b64(deck.name)}\t${deck.main.join(',')}\t${deck.extra.join(',')}\t${deck.side.join(',')}`,
  );
  const input = new TextEncoder().encode(lines.join('\n'));
  const ptr = e.alloc(input.length);
  new Uint8Array(e.memory.buffer, ptr, input.length).set(input);
  e.classify(ptr, input.length);
  e.dealloc(ptr, input.length);
  const json = new TextDecoder().decode(
    new Uint8Array(e.memory.buffer, e.result_ptr(), e.result_len()),
  );
  return JSON.parse(json).decks[0];
}

function compareDeck(wasm, py) {
  const issues = [];
  const check = (label, a, b) => {
    if (a !== b) issues.push(`${label}: wasm=${JSON.stringify(a)} python=${JSON.stringify(b)}`);
  };
  check('label', wasm.label, py.label);
  check('deck_type', wasm.deck_type, py.deck_type);
  check('primary', wasm.primary, py.primary);
  check('total_copies', wasm.total_copies, py.total_copies);
  check('total_cards', wasm.total_cards, py.total_cards);
  check('qualified_series', wasm.qualified_series, py.qualified_series);
  check('selected_series', wasm.selected_series, py.selected_series);
  check('combined', JSON.stringify(wasm.combined), JSON.stringify(py.combined));

  const wm = new Map(wasm.series.map((s) => [s.name, s]));
  const pm = new Map(py.series.map((s) => [s.name, s]));
  for (const name of new Set([...wm.keys(), ...pm.keys()])) {
    const w = wm.get(name);
    const p = pm.get(name);
    if (!w || !p) {
      issues.push(`series ${name}: presence wasm=${Boolean(w)} python=${Boolean(p)}`);
      continue;
    }
    for (const key of ['kind', 'cards', 'copies', 'qualified', 'selected', 'winner', 'dropped_by']) {
      check(`series ${name}.${key}`, w[key], p[key]);
    }
  }
  const wa = new Map(wasm.assignments.map((a) => [a.id, a.series]));
  const pa = new Map(py.assignments.map((a) => [a.id, a.series]));
  for (const id of new Set([...wa.keys(), ...pa.keys()])) {
    check(`assignment ${id}`, wa.get(id) ?? null, pa.get(id) ?? null);
  }
  return issues;
}

const deckPayload = await getJson('/api/decks');
const decks = deckPayload.decks || [];
const { cards, setnames } = await loadAllCards(decks);
const pyPayload = await getJson('/api/classify', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ threshold: 5, metric: 'cards', decks: 'all' }),
});
const pyById = new Map(pyPayload.decks.map((d) => [d.id, d]));
let bad = 0;
for (const deck of decks) {
  const py = pyById.get(deck.id);
  if (!py) {
    console.error(`${deck.id}: missing python result`);
    bad++;
    continue;
  }
  const wasm = runWasm(deck, cards, setnames);
  const issues = compareDeck(wasm, py);
  if (issues.length) {
    bad++;
    console.error(`\n${deck.id} (${deck.name})`);
    for (const issue of issues.slice(0, 8)) console.error(`  ${issue}`);
  }
}
console.log(`\nchecked ${decks.length} decks; mismatches=${bad}`);
if (bad) process.exit(1);
