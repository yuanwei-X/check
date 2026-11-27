import fs from 'node:fs';

const wasmPath = new URL('./web/card-pie-core.wasm', import.meta.url);
const bytes = fs.readFileSync(wasmPath);
const { instance } = await WebAssembly.instantiate(bytes, {});
const e = instance.exports;

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
const card = (id, name, desc, setcodes = '', type = 1, race = 0, attribute = 0) =>
  `C\t${id}\t${b64(name)}\t${b64(desc)}\t${setcodes}\t${type}\t${race}\t${attribute}`;

const lines = [
  'T\t5\tcards',
  `S\t690\t${b64('测试系列')}`,
  `S\t691\t${b64('第二系列')}`,
  `S\t692\t${b64('测试系列强化')}`,
  `S\t693\t${b64('未达阈值系列')}`,
  `S\t695\t${b64('均测系列')}`,
];
for (let i = 1; i <= 5; i++) {
  lines.push(card(i, `测试卡${i}`, `「测试系列」相关的效果 ${i}`, '690'));
}
lines.push(card(6, '双字段卡', '「测试系列」「测试系列强化」相关的效果', '690,692'));
for (let i = 7; i <= 10; i++) {
  lines.push(card(i, `强化卡${i}`, `「测试系列强化」相关的效果 ${i}`, '692'));
}
for (let i = 11; i <= 15; i++) {
  lines.push(card(i, `第二卡${i}`, `「第二系列」相关的效果 ${i}`, '691'));
}
for (let i = 16; i <= 19; i++) {
  lines.push(card(i, `小系列卡${i}`, `「未达阈值系列」相关的效果 ${i}`, '693'));
}
lines.push(card(20, '无关卡', '没有系列字段。'));
lines.push(`D\t${b64('deck-1')}\t${b64('测试卡组')}\t1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20\t\t`);

for (let i = 100; i < 105; i++) {
  lines.push(card(i, `均系列卡${i}`, '「均测系列」相关的效果', '695'));
}
for (let i = 105; i < 111; i++) {
  lines.push(card(i, `暗龙${i}`, '无字段。', '', 1, 0x2000, 0x20));
}
for (let i = 111; i < 116; i++) {
  lines.push(card(i, `暗战士${i}`, '无字段。', '', 1, 0x1, 0x20));
}
lines.push(`D\t${b64('deck-2')}\t${b64('均测试')}\t100,101,102,103,104,105,106,107,108,109,110,111,112,113,114,115\t\t`);

for (let i = 200; i < 205; i++) {
  lines.push(card(i, `光机械${i}`, '无字段。', '', 1, 0x20, 0x10));
}
lines.push(`D\t${b64('deck-3')}\t${b64('无名字均测试')}\t200,201,202,203,204\t\t`);

const input = new TextEncoder().encode(lines.join('\n'));
const ptr = e.alloc(input.length);
new Uint8Array(e.memory.buffer, ptr, input.length).set(input);
const len = e.classify(ptr, input.length);
e.dealloc(ptr, input.length);
const outPtr = e.result_ptr();
const outLen = e.result_len();
const json = new TextDecoder().decode(new Uint8Array(e.memory.buffer, outPtr, outLen));
const result = JSON.parse(json);

console.log('classify returned', len, 'result_len', outLen);
console.log(JSON.stringify(result.decks.map((d) => ({ label: d.label, qualified: d.qualified_series, selected: d.selected_series, series: d.series.map((s) => [s.name, s.kind, s.cards, s.copies, s.selected, s.dropped_by]) })), null, 2));

const fail = (msg) => {
  console.error('FAIL:', msg);
  process.exit(1);
};
if (!result.ok) fail('ok is false');
if (result.metric !== 'cards') fail('metric');
const [deck, uniformDeck, noNameDeck] = result.decks;

if (deck.label !== '测试系列 第二系列') fail(`label=${deck.label}`);
if (deck.deck_type !== '测试系列 第二系列卡组') fail(`deck_type=${deck.deck_type}`);
if (deck.qualified_series !== 2) fail(`qualified_series=${deck.qualified_series}`);
if (deck.selected_series !== 2) fail(`selected_series=${deck.selected_series}`);
if (deck.total_copies !== 20 || deck.total_cards !== 20) fail('totals');
const byName = Object.fromEntries(deck.series.map((s) => [s.name, s]));
if (!byName['测试系列'].winner || byName['测试系列'].copies !== 6) fail('测试系列 winner');
if (!byName['第二系列'].winner || byName['第二系列'].copies !== 5) fail('第二系列 winner');
if (byName['测试系列强化'].winner) fail('subfield should lose');
if (byName['测试系列强化'].dropped_by !== '测试系列') fail('dropped_by');
if (byName['未达阈值系列'].qualified) fail('small series should not qualify');
const assignment = Object.fromEntries(deck.assignments.map((a) => [a.id, a.series]));
if (assignment[6] !== '测试系列') fail(`parent priority assignment=${assignment[6]}`);
if (assignment[7] !== '测试系列强化') fail(`child-only assignment=${assignment[7]}`);
if (assignment[11] !== '第二系列') fail(`second assignment=${assignment[11]}`);
if (assignment[20] !== null) fail(`other assignment=${assignment[20]}`);

if (uniformDeck.label !== '均测系列 暗龙均') fail(`uniform label=${uniformDeck.label}`);
if (uniformDeck.qualified_series !== 2 || uniformDeck.selected_series !== 2) fail('uniform count');
const uniform = uniformDeck.series.find((s) => s.kind === 'uniform');
if (!uniform || uniform.name !== '暗龙均' || uniform.cards !== 6 || !uniform.selected) fail('uniform series');
if (uniform.sources.join(',') !== 'attribute_race') fail(`uniform sources=${uniform.sources}`);
const uniformAssignment = Object.fromEntries(uniformDeck.assignments.map((a) => [a.id, a.series]));
if (uniformAssignment[105] !== '暗龙均') fail(`uniform assignment=${uniformAssignment[105]}`);
if (uniformAssignment[111] !== null) fail(`non-uniform assignment=${uniformAssignment[111]}`);

if (noNameDeck.label !== '光机械均') fail(`no-name uniform label=${noNameDeck.label}`);
if (noNameDeck.qualified_series !== 1 || noNameDeck.selected_series !== 1) fail('no-name uniform count');
console.log('OK: all assertions passed');
