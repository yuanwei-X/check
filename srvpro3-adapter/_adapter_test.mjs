import fs from 'node:fs';

const bytes = fs.readFileSync(new URL('./srvpro3-adapter.wasm', import.meta.url));
const { instance } = await WebAssembly.instantiate(bytes, {});
const e = instance.exports;
const memory = () => new Uint8Array(e.memory.buffer);

function classify(payload) {
  const input = Buffer.from(JSON.stringify(payload));
  const ptr = e.allocate(input.length);
  memory().set(input, ptr);
  const packed = e.classify_deck(ptr, input.length);
  const outPtr = Number(packed & 0xffffffffn);
  const outLen = Number(packed >> 32n);
  const output = Buffer.from(memory().slice(outPtr, outPtr + outLen)).toString('utf8');
  e.release(ptr, input.length);
  e.release(outPtr, outLen);
  return JSON.parse(output);
}

const card = (code, setcode) => ({
  code,
  alias: 0,
  setcode: [setcode, 0, 0, 0],
  card_type: 1,
  level: 4,
  attribute: 1,
  race: 1,
  attack: 1000,
  defense: 1000,
  lscale: 0,
  rscale: 0,
  link_marker: 0,
  ot: 0,
  category: 0,
});

const main = [];
for (let i = 1; i <= 5; i++) main.push(card(1000 + i, 0x10db));
for (let i = 1; i <= 5; i++) main.push(card(2000 + i, 0x2073));
main.push({ code: 9999, missing: true });

console.log(classify({ main, extra: [], side: [] }));
console.log(classify({ main: [card(1, 0x0183)], extra: [], side: [] }));
