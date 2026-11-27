import fs from 'node:fs';

const CDP = 'http://127.0.0.1:9222';
const target = (await (await fetch(`${CDP}/json/list`)).json()).find((item) => item.type === 'page');
if (!target) throw new Error('no page target');
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = reject;
});

let nextId = 1;
const pending = new Map();
const errors = [];
ws.onmessage = (event) => {
  const message = JSON.parse(event.data);
  if (message.id && pending.has(message.id)) {
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(new Error(JSON.stringify(message.error)));
    else resolve(message.result);
    return;
  }
  if (message.method === 'Runtime.exceptionThrown') {
    errors.push(message.params.exceptionDetails.text || 'exception');
  }
  if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') {
    errors.push(message.params.entry.text);
  }
};

function send(method, params = {}) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression) {
  const result = await send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  }
  return result.result.value;
}

async function waitFor(expression, label, timeout = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const value = await evaluate(expression);
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  throw new Error(`timeout waiting for ${label}`);
}

const checks = [];
function check(name, condition, detail = '') {
  checks.push({ name, ok: Boolean(condition), detail });
  console.log(`${condition ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}

await send('Runtime.enable');
await send('Log.enable');
await send('Page.enable');
await send('Page.navigate', { url: 'http://127.0.0.1:8765/?deck=deck/PK.ydk' });
await new Promise((resolve) => setTimeout(resolve, 600));

await waitFor(
  `document.querySelector('#deck-view') && !document.querySelector('#deck-view').classList.contains('hidden') && document.querySelector('#verdict-label').textContent !== '—'`,
  'initial deck',
);
const initialLabel = await evaluate(`document.querySelector('#verdict-label').textContent`);
const initialType = await evaluate(`document.querySelector('#verdict-type').textContent`);
check('initial label', initialLabel === '幻影骑士团 超量龙', initialLabel);
check('initial deck_type', initialType === '幻影骑士团 超量龙卡组', initialType);
check('initial stat series', (await evaluate(`document.querySelector('#stat-series').textContent`)) === '2');
check('initial card rows', (await evaluate(`document.querySelectorAll('#card-body tr.card-main').length`)) === 43);

await evaluate(`(() => { const el = document.querySelector('#threshold'); el.value = '10'; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
await waitFor(`document.querySelector('#threshold-value').textContent === '10'`, 'threshold 10');
await waitFor(`document.querySelector('#verdict-label').textContent === '幻影骑士团 暗属性均'`, 'label at threshold 10');
check('threshold 10 label', true, await evaluate(`document.querySelector('#verdict-label').textContent`));
check('threshold 10 series', (await evaluate(`document.querySelector('#stat-series').textContent`)) === '2');

await evaluate(`(() => { const el = document.querySelector('#threshold'); el.value = '5'; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
await waitFor(`document.querySelector('#verdict-label').textContent === '幻影骑士团 超量龙'`, 'label back at 5');

await evaluate(`document.querySelector('#metric-toggle button[data-metric="cards"]').click()`);
await waitFor(`document.querySelector('#metric-toggle button[data-metric="cards"]').classList.contains('active')`, 'cards metric');
check('cards metric label', (await evaluate(`document.querySelector('#verdict-label').textContent`)) === '幻影骑士团 超量龙');

await evaluate(`document.querySelector('.winner-row[data-series="幻影骑士团"]').click()`);
await waitFor(`!document.querySelector('#filter-chip').classList.contains('hidden')`, 'series filter');
const chipName = await evaluate(`document.querySelector('#filter-chip-name').textContent`);
check('series filter chip', chipName === '幻影骑士团', chipName);
const filteredRows = await evaluate(`document.querySelectorAll('#card-body tr.card-main').length`);
check('series filter rows non-empty', filteredRows > 0, String(filteredRows));

await evaluate(`document.querySelector('#clear-filter').click()`);
await waitFor(`document.querySelector('#filter-chip').classList.contains('hidden')`, 'clear filter');
check('clear filter', true);

await evaluate(`(() => { const el = document.querySelector('#card-search'); el.value = '25538345'; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
await waitFor(`document.querySelectorAll('#card-body tr.card-main').length === 1`, 'card search');
check('card search unique', true);
await evaluate(`document.querySelector('#card-body tr.card-main').click()`);
await waitFor(`document.querySelectorAll('#card-body tr.detail-row').length === 1`, 'card detail');
check('card detail opens', true);

const uploadText = fs.readFileSync(new URL('../deck/PK.ydk', import.meta.url), 'utf8');
await evaluate(`(async () => {
  const text = ${JSON.stringify(uploadText)};
  const file = new File([text], 'test-upload.ydk', { type: 'text/plain' });
  const dt = new DataTransfer();
  dt.items.add(file);
  const input = document.querySelector('#file-input');
  input.files = dt.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
})()`);
await waitFor(`document.querySelector('#deck-source').textContent === '本地卡组'`, 'upload deck', 20000);
await waitFor(`document.querySelector('#verdict-type').textContent.includes('卡组') && document.querySelector('#stat-copies').textContent !== '—'`, 'upload classification', 20000);
check('upload ydk', true, await evaluate(`document.querySelector('#deck-path').textContent`));

await evaluate(`document.querySelector('#export-btn').click()`);
await waitFor(`document.querySelector('#toast').textContent.includes('已导出')`, 'export toast');
check('export JSON', true, await evaluate(`document.querySelector('#toast').textContent`));

await evaluate(`document.querySelector('[data-deck-id="deck/520/PK椅子王.ydk"]')?.click()`);
await waitFor(`document.querySelector('#deck-title').textContent !== 'PK' && document.querySelector('#deck-title').textContent !== '—'`, 'deck switch');
check('deck switch', true, await evaluate(`document.querySelector('#deck-title').textContent`));

check('no console errors', errors.length === 0, errors.join(' | '));
const failed = checks.filter((item) => !item.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
if (failed.length) process.exit(1);
ws.close();
