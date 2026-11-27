'use strict';

/* ------------------------------------------------------------------------- */
/* tiny helpers                                                              */
/* ------------------------------------------------------------------------- */
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

const state = {
  wasm: null,
  info: null,
  serverError: '',
  serverDecks: [],
  uploads: [],
  deck: null,
  result: null,
  cards: new Map(),
  setnames: {},
  missing: [],
  threshold: 5,
  metric: 'cards',
  source: 'all',
  search: '',
  cardFilter: 'all',
  cardSearch: '',
  seriesFilter: null,
  expanded: new Set(),
  busy: false,
};

const els = {
  serverPill: $('#server-pill'),
  uploadBtn: $('#upload-btn'),
  fileInput: $('#file-input'),
  fatal: $('#fatal'),
  deckCount: $('#deck-count'),
  deckSearch: $('#deck-search'),
  sourceTabs: $('#source-tabs'),
  deckList: $('#deck-list'),
  dbDot: $('#db-dot'),
  dbNote: $('#db-note'),
  emptyState: $('#empty-state'),
  emptyUpload: $('#empty-upload'),
  deckView: $('#deck-view'),
  deckSource: $('#deck-source'),
  deckPath: $('#deck-path'),
  deckTitle: $('#deck-title'),
  deckMeta: $('#deck-meta'),
  exportBtn: $('#export-btn'),
  verdictLabel: $('#verdict-label'),
  verdictType: $('#verdict-type'),
  verdictDesc: $('#verdict-desc'),
  verdictTags: $('#verdict-tags'),
  verdictNote: $('#verdict-note'),
  threshold: $('#threshold'),
  thresholdValue: $('#threshold-value'),
  thresholdUnit: $('#threshold-unit'),
  metricToggle: $('#metric-toggle'),
  reclassifyBtn: $('#reclassify-btn'),
  combinedBanner: $('#combined-banner'),
  combinedTitle: $('#combined-title'),
  combinedText: $('#combined-text'),
  statCopies: $('#stat-copies'),
  statCards: $('#stat-cards'),
  statMissing: $('#stat-missing'),
  statSeries: $('#stat-series'),
  statSeriesNote: $('#stat-series-note'),
  statPrimary: $('#stat-primary'),
  statPrimaryNote: $('#stat-primary-note'),
  winnersList: $('#winners-list'),
  winnersSub: $('#winners-sub'),
  winnersCount: $('#winners-count'),
  seriesList: $('#series-list'),
  seriesCountLabel: $('#series-count-label'),
  cardSearch: $('#card-search'),
  cardFilter: $('#card-filter'),
  filterChip: $('#filter-chip'),
  filterChipName: $('#filter-chip-name'),
  clearFilter: $('#clear-filter'),
  cardBody: $('#card-body'),
  cardEmpty: $('#card-empty'),
  cardsSub: $('#cards-sub'),
  toast: $('#toast'),
  dropOverlay: $('#drop-overlay'),
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function num(value) {
  return Number(value || 0).toLocaleString('zh-CN');
}

function b64(value) {
  const bytes = encoder.encode(String(value ?? ''));
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

function uniqueIds(deck) {
  return [...new Set([...(deck.main || []), ...(deck.extra || []), ...(deck.side || [])])];
}

function deckUsage(deck) {
  const usage = new Map();
  for (const id of [...(deck.main || []), ...(deck.extra || []), ...(deck.side || [])]) {
    usage.set(id, (usage.get(id) || 0) + 1);
  }
  return usage;
}

function deckTotal(deck) {
  return (deck.main?.length || 0) + (deck.extra?.length || 0) + (deck.side?.length || 0);
}

function allDecks() {
  return [...state.serverDecks, ...state.uploads];
}

function findDeck(id) {
  return allDecks().find((deck) => deck.id === id) || null;
}

function setBusy(value) {
  state.busy = value;
  els.deckView.classList.toggle('busy', value);
}

let toastTimer = 0;
function toast(message, ms = 2600) {
  clearTimeout(toastTimer);
  els.toast.textContent = message;
  els.toast.classList.add('show');
  toastTimer = setTimeout(() => els.toast.classList.remove('show'), ms);
}

function showFatal(message) {
  els.fatal.textContent = message;
  els.fatal.classList.remove('hidden');
  toast(message, 4200);
}

function clearFatal() {
  els.fatal.classList.add('hidden');
  els.fatal.textContent = '';
}

async function api(path, options) {
  const response = await fetch(path, options);
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error(`服务器返回了无效响应（HTTP ${response.status}）`);
  }
  if (!response.ok || payload.ok === false) {
    throw new Error(payload.error || `请求失败（HTTP ${response.status}）`);
  }
  return payload;
}

/* ------------------------------------------------------------------------- */
/* WebAssembly                                                               */
/* ------------------------------------------------------------------------- */
async function initWasm() {
  const response = await fetch('card-pie-core.wasm', { cache: 'no-store' });
  if (!response.ok) throw new Error('无法加载 card-pie-core.wasm');
  const bytes = await response.arrayBuffer();
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const exports = instance.exports;
  for (const name of ['alloc', 'dealloc', 'classify', 'result_ptr', 'result_len', 'memory']) {
    if (!(name in exports)) throw new Error(`WASM 缺少导出：${name}`);
  }
  state.wasm = exports;
}

function runWasm(deck, cards, setnames, threshold, metric) {
  const exports = state.wasm;
  if (!exports) throw new Error('WASM 尚未加载');

  const usage = deckUsage(deck);
  const codes = new Set();
  const lines = [`T\t${threshold}\t${metric}`];

  for (const id of usage.keys()) {
    const card = cards.get(id);
    if (!card) continue;
    for (const code of card.setcodes || []) codes.add(code);
    lines.push(
      `C\t${id}\t${b64(card.name)}\t${b64(card.desc)}\t${(card.setcodes || []).join(',')}\t${card.type || 0}\t${card.race || 0}\t${card.attribute || 0}`,
    );
  }
  for (const code of [...codes].sort((a, b) => a - b)) {
    const name = setnames[code] ?? setnames[String(code)];
    if (name) lines.push(`S\t${code}\t${b64(name)}`);
  }
  lines.push(
    `D\t${b64(deck.id)}\t${b64(deck.name)}\t${(deck.main || []).join(',')}\t${(deck.extra || []).join(',')}\t${(deck.side || []).join(',')}`,
  );

  const payload = encoder.encode(lines.join('\n'));
  const ptr = exports.alloc(payload.length);
  new Uint8Array(exports.memory.buffer, ptr, payload.length).set(payload);
  try {
    exports.classify(ptr, payload.length);
  } finally {
    exports.dealloc(ptr, payload.length);
  }
  const outPtr = exports.result_ptr();
  const outLen = exports.result_len();
  const text = decoder.decode(new Uint8Array(exports.memory.buffer, outPtr, outLen));
  const data = JSON.parse(text);
  if (!data.ok) throw new Error('WASM 判定失败');
  if (!data.decks || !data.decks.length) throw new Error('WASM 没有返回卡组结果');
  return data.decks[0];
}

/* ------------------------------------------------------------------------- */
/* server / deck library                                                     */
/* ------------------------------------------------------------------------- */
async function initServer() {
  try {
    const [info, decks] = await Promise.all([api('/api/info'), api('/api/decks')]);
    state.info = info;
    state.serverDecks = (decks.decks || []).map((deck) => ({
      ...deck,
      source: 'server',
      path: deck.id,
    }));
    state.serverError = '';
    els.serverPill.className = 'pill pill-ok';
    els.serverPill.innerHTML = `<i></i><span>服务器 · ${num(info.cards)} 张卡</span>`;
    els.dbDot.classList.remove('bad');
    els.dbNote.textContent = `${num(info.cards)} 张卡 · ${num(state.serverDecks.length)} 个卡组`;
  } catch (error) {
    state.serverError = error.message;
    els.serverPill.className = 'pill pill-bad';
    els.serverPill.innerHTML = '<i></i><span>服务器未连接</span>';
    els.dbDot.classList.add('bad');
    els.dbNote.textContent = '服务器不可用，只能浏览本地卡组';
    throw error;
  }
}

function renderDeckList() {
  const query = state.search.trim().toLowerCase();
  let list = allDecks().filter((deck) => {
    if (state.source === 'server' && deck.source !== 'server') return false;
    if (state.source === 'upload' && deck.source !== 'upload') return false;
    return true;
  });
  if (query) {
    list = list.filter((deck) => {
      const haystack = `${deck.name} ${deck.path || ''} ${deck.id}`.toLowerCase();
      return haystack.includes(query);
    });
  }

  els.deckCount.textContent = `${list.length}/${allDecks().length}`;
  if (!list.length) {
    els.deckList.innerHTML = '<div class="side-empty">没有匹配的卡组</div>';
    return;
  }
  els.deckList.innerHTML = list
    .map((deck) => {
      const active = state.deck && state.deck.id === deck.id ? ' active' : '';
      return `<button class="deck-item${active}" data-deck-id="${esc(deck.id)}" type="button" role="option">
        <span class="deck-icon">YDK</span>
        <span class="deck-copy">
          <span class="deck-name">${esc(deck.name)}</span>
          <span class="deck-sub">${esc(deck.path || deck.id)}</span>
        </span>
        <span class="deck-total">${deckTotal(deck)}</span>
      </button>`;
    })
    .join('');
}

function showDeckShell(deck) {
  els.emptyState.classList.add('hidden');
  els.deckView.classList.remove('hidden');
  els.deckSource.textContent = deck.source === 'upload' ? '本地卡组' : '服务器卡组';
  els.deckSource.className = deck.source === 'upload' ? 'badge upload' : 'badge';
  els.deckPath.textContent = deck.path || deck.id;
  els.deckTitle.textContent = deck.name;
  els.deckMeta.innerHTML = `主卡组 <b>${deck.main?.length || 0}</b> · 额外 <b>${deck.extra?.length || 0}</b> · 副卡组 <b>${deck.side?.length || 0}</b> · 共 <b>${deckTotal(deck)}</b> 张`;
  $('#main-panel').scrollTop = 0;
}

async function selectDeck(deck) {
  if (!deck || state.busy) return;
  state.deck = deck;
  state.result = null;
  state.cards = new Map();
  state.setnames = {};
  state.missing = [];
  state.seriesFilter = null;
  state.cardFilter = 'all';
  state.cardSearch = '';
  state.expanded.clear();
  els.cardSearch.value = '';
  $$('#card-filter button').forEach((button) => {
    button.classList.toggle('active', button.dataset.filter === 'all');
  });
  renderDeckList();
  showDeckShell(deck);
  setBusy(true);
  els.verdictLabel.textContent = '判定中…';
  els.verdictType.textContent = '正在读取卡片数据';
  els.verdictDesc.textContent = '正在从本地卡池读取卡片字段与效果文本。';

  try {
    const ids = uniqueIds(deck);
    const data = await api('/api/cards', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids }),
    });
    state.cards = new Map((data.cards || []).map((card) => [card.id, card]));
    state.setnames = data.setnames || {};
    state.missing = data.missing || [];
    classifyCurrent();
    clearFatal();
  } catch (error) {
    els.verdictLabel.textContent = '读取失败';
    els.verdictType.textContent = '无法判定';
    els.verdictDesc.textContent = error.message;
    els.verdictTags.innerHTML = '';
    showFatal(`读取卡片失败：${error.message}`);
  } finally {
    setBusy(false);
  }
}

/* ------------------------------------------------------------------------- */
/* classification + rendering                                                */
/* ------------------------------------------------------------------------- */
function classifyCurrent() {
  if (!state.deck) return;
  if (!state.wasm) throw new Error('WASM 尚未加载');
  const result = runWasm(
    state.deck,
    state.cards,
    state.setnames,
    state.threshold,
    state.metric,
  );
  state.result = result;
  renderResult();
}

function renderResult() {
  const result = state.result;
  if (!result) return;

  const series = Array.isArray(result.series) ? result.series : [];
  const byName = new Map(series.map((item) => [item.name, item]));
  const combined = Array.isArray(result.combined) ? result.combined : [];
  let selected = combined.map((name) => byName.get(name)).filter(Boolean);
  if (!selected.length) selected = series.filter((item) => item.selected || item.winner).slice(0, 2);
  const qualified = series.filter((item) => item.qualified);
  const label = result.label || '未分类';
  const deckType = result.deck_type || (label === '未分类' ? '未分类' : `${label}卡组`);

  els.verdictLabel.textContent = label;
  els.verdictLabel.classList.toggle('long', label.length > 14);
  els.verdictType.textContent = deckType;
  els.verdictNote.textContent = `仅依据卡片构成 · 按种类阈值 ${state.threshold}`;

  if (!selected.length) {
    els.verdictDesc.textContent = `没有系列达到当前阈值（${state.threshold} 种不同卡），暂未判定为特定卡组。`;
  } else if (combined.length > 1) {
    els.verdictDesc.textContent = `有 ${qualified.length} 个系列合格，按张数权重保留前二：${combined.join(' + ')}。`;
  } else if (selected.every((item) => item.kind === 'uniform')) {
    els.verdictDesc.textContent = `没有有名系列达到阈值，按剩余怪兽的种族/属性补判为「${label}」。`;
  } else {
    const omittedText = qualified.length > selected.length
      ? ` 其余 ${qualified.length - selected.length} 个按权重省略。`
      : '';
    els.verdictDesc.textContent = `有 ${qualified.length} 个系列合格，主判定为「${label}」。${omittedText}`;
  }

  els.verdictTags.innerHTML = combined.length
    ? combined
        .map(
          (name, index) =>
            `<span class="verdict-tag${index === 0 ? ' primary' : ''}">${esc(name)}</span>`,
        )
        .join('')
    : '<span class="verdict-tag muted-tag">未分类</span>';

  els.combinedBanner.classList.toggle('hidden', selected.length < 2);
  if (selected.length >= 2) {
    els.combinedTitle.textContent = '组合卡组';
    els.combinedText.textContent = `按张数权重保留前二：${combined.join(' + ')}，其余合格系列省略。`;
  }

  els.statCopies.textContent = num(result.total_copies);
  els.statCards.textContent = num(result.total_cards);
  els.statMissing.textContent = state.missing.length
    ? `缺失 ${state.missing.length} 张卡`
    : '全部已识别';
  els.statSeries.textContent = num(selected.length);
  els.statSeriesNote.textContent = qualified.length
    ? `${qualified.length} 个合格 · 保留前二`
    : '没有合格系列';
  els.statPrimary.textContent = result.primary || combined[0] || '未分类';
  els.statPrimaryNote.textContent = selected.length > 1 ? '组合卡组的第一主系列' : '按张数权重排序';

  els.winnersCount.textContent = `${selected.length} 个`;
  els.winnersSub.textContent = selected.length
    ? '按张数权重保留前二，点击查看卡片'
    : '没有达到阈值的系列';

  els.seriesCountLabel.textContent = `${series.length} 个候选 · ${qualified.length} 个合格 · 保留 ${selected.length}`;

  renderWinners(selected, result);
  renderSeries(series);
  renderCards();
  updateFilterChip();
}

function renderWinners(winners, result) {
  if (!winners.length) {
    els.winnersList.innerHTML =
      '<div class="winners-empty">没有系列达到阈值。可以降低阈值，或确认该卡组是否以单卡组合为主。</div>';
    return;
  }
  const maxCopies = Math.max(...winners.map((item) => item.copies), 1);
  els.winnersList.innerHTML = winners
    .map((item, index) => {
      const percent = result.total_copies
        ? ((item.copies / result.total_copies) * 100).toFixed(1)
        : '0.0';
      const width = Math.max(4, Math.round((item.copies / maxCopies) * 100));
      return `<button class="winner-row" type="button" data-series="${esc(item.name)}">
        <span class="winner-rank">${String(index + 1).padStart(2, '0')}</span>
        <span class="winner-main">
          <span class="winner-name">${esc(item.name)}</span>
          <span class="winner-meta">${num(item.copies)} 张 · ${num(item.cards)} 种</span>
          <span class="winner-bar"><i style="width:${width}%"></i></span>
        </span>
        <span class="winner-pct">${percent}%</span>
      </button>`;
    })
    .join('');
}

function renderSeries(series) {
  if (!series.length) {
    els.seriesList.innerHTML =
      '<div class="series-empty">没有识别到至少两张卡组成的系列。卡组可能以单卡组合为主，或卡片缺少 setcode/效果文本。</div>';
    return;
  }
  const maxCopies = Math.max(...series.map((item) => item.copies), 1);
  els.seriesList.innerHTML = series
    .map((item, index) => {
      const status = item.selected
        ? item.kind === 'uniform'
          ? '<span class="tag tag-warn">均系列 · 补判</span>'
          : '<span class="tag tag-named">主判定</span>'
        : item.winner
          ? '<span class="tag tag-warn">合格 · 未入选</span>'
          : item.qualified
            ? '<span class="tag tag-warn">合格 · 已归并</span>'
            : '<span class="tag tag-small">未达阈值</span>';
      const width = Math.max(3, Math.round((item.copies / maxCopies) * 100));
      const sources = [];
      if (item.sources?.includes('setcode')) sources.push('字段');
      if (item.sources?.includes('mention')) sources.push('文本提及');
      if (item.kind === 'uniform') sources.push('剩余怪兽种族/属性');
      const topCards = (item.top_cards || [])
        .map((card) => `${esc(card.name)}×${card.copies}`)
        .join('、');
      const dropped = item.dropped_by
        ? `<span class="evidence-dropped">子字段归入「${esc(item.dropped_by)}」</span>`
        : '';
      const active = state.seriesFilter === item.name ? ' active' : '';
      return `<button class="evidence-row${item.selected ? ' winner' : ''}${active}" type="button" data-series="${esc(item.name)}">
        <span class="evidence-top">
          <span class="evidence-name-line">
            <span class="evidence-rank">${String(index + 1).padStart(2, '0')}</span>
            <strong class="evidence-name">${esc(item.name)}</strong>
            ${status}
          </span>
          <span class="evidence-count">${num(item.copies)} 张 / ${num(item.cards)} 种</span>
        </span>
        <span class="evidence-bar"><i style="width:${width}%"></i></span>
        <span class="evidence-meta">
          <span>${sources.join(' + ') || '未标明来源'}</span>
          ${dropped}
        </span>
        <span class="evidence-members">${topCards || '—'}</span>
      </button>`;
    })
    .join('');
}

function assignmentMap() {
  const map = new Map();
  for (const item of state.result?.assignments || []) {
    map.set(item.id, item.series ?? null);
  }
  return map;
}

function cardArea(deck, id) {
  const areas = [];
  if ((deck.main || []).includes(id)) areas.push('主');
  if ((deck.extra || []).includes(id)) areas.push('额外');
  if ((deck.side || []).includes(id)) areas.push('副');
  return areas.join('/');
}

function filteredCardRows() {
  if (!state.deck || !state.result) return [];
  const usage = deckUsage(state.deck);
  const assignments = assignmentMap();
  const winnerNames = new Set(state.result.combined || []);
  const seriesFilter = state.seriesFilter;
  const cardFilter = state.cardFilter;
  const search = state.cardSearch.trim().toLowerCase();

  let rows = [...usage.entries()].map(([id, count]) => {
    const card = state.cards.get(id) || null;
    return {
      id,
      count,
      card,
      area: cardArea(state.deck, id),
      series: assignments.get(id) ?? null,
    };
  });

  rows = rows.filter((row) => {
    if (seriesFilter) return row.series === seriesFilter;
    if (cardFilter === 'series') return Boolean(row.series);
    if (cardFilter === 'other') return !row.series || !winnerNames.has(row.series);
    return true;
  });

  if (search) {
    rows = rows.filter((row) => {
      const name = row.card?.name || '';
      return name.toLowerCase().includes(search) || String(row.id).includes(search);
    });
  }

  rows.sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    return (a.card?.name || '').localeCompare(b.card?.name || '', 'zh-CN');
  });
  return rows;
}

const CHEVRON_SVG =
  '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5 7.5 5 5 5-5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';

function renderCards() {
  if (!state.deck || !state.result) return;
  const rows = filteredCardRows();
  const assignments = assignmentMap();
  const winnerNames = new Set(state.result.combined || []);

  if (!rows.length) {
    els.cardBody.innerHTML = '';
    els.cardEmpty.classList.remove('hidden');
  } else {
    els.cardEmpty.classList.add('hidden');
    els.cardBody.innerHTML = rows
      .map((row) => {
        const card = row.card;
        const name = card?.name || `未知卡片 #${row.id}`;
        const desc = card?.desc || '';
        const open = state.expanded.has(row.id);
        const seriesName = assignments.get(row.id) ?? null;
        const seriesChip = seriesName
          ? `<span class="series-chip${winnerNames.has(seriesName) ? '' : ' other'}">${esc(seriesName)}</span>`
          : '<span class="series-chip other">其他</span>';
        const areaTag = row.area ? `<span class="area-tag">${row.area}</span>` : '';
        const preview = desc
          ? `<div class="effect-preview">${esc(desc)}</div>`
          : '<div class="effect-preview empty">（无效果文本）</div>';
        const detail = open
          ? `<tr class="detail-row"><td colspan="5"><div class="card-detail">
              <p>${esc(desc || '（卡池中缺少这张卡，无法显示效果文本）')}</p>
              <div class="detail-tags">
                <span class="detail-tag">密码 ${row.id}</span>
                <span class="detail-tag">${esc(areaTag ? row.area : '未知区域')}</span>
                <span class="detail-tag">张数 ${row.count}</span>
                <span class="detail-tag">系列 ${esc(seriesName || '未归属')}</span>
              </div>
            </div></td></tr>`
          : '';
        return `<tr class="card-main${open ? ' open' : ''}" data-id="${row.id}" tabindex="0">
          <td><span class="count-pill">${row.count}</span></td>
          <td>
            <span class="card-name">${esc(name)} ${areaTag}</span>
            <span class="card-id${card ? '' : ' missing'}">#${row.id}</span>
          </td>
          <td class="col-series">${seriesChip}</td>
          <td class="col-effect">${preview}</td>
          <td><button class="expand-btn" type="button" aria-label="展开效果">${CHEVRON_SVG}</button></td>
        </tr>${detail}`;
      })
      .join('');
  }

  els.cardsSub.textContent = `${num(state.result.total_cards)} 种 · 显示 ${num(rows.length)} 种`;
  updateFilterChip();
}

function updateFilterChip() {
  const active = Boolean(state.seriesFilter);
  els.filterChip.classList.toggle('hidden', !active);
  if (active) els.filterChipName.textContent = state.seriesFilter;
}

function setSeriesFilter(name) {
  state.seriesFilter = state.seriesFilter === name ? null : name;
  if (state.seriesFilter) {
    state.cardFilter = 'all';
    $$('#card-filter button').forEach((button) => {
      button.classList.toggle('active', button.dataset.filter === 'all');
    });
  }
  renderSeries(state.result?.series || []);
  renderCards();
}

/* ------------------------------------------------------------------------- */
/* events                                                                    */
/* ------------------------------------------------------------------------- */
function bindEvents() {
  els.deckSearch.addEventListener('input', () => {
    state.search = els.deckSearch.value;
    renderDeckList();
  });

  els.sourceTabs.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-source]');
    if (!button) return;
    state.source = button.dataset.source;
    $$('#source-tabs button').forEach((item) => {
      item.classList.toggle('active', item === button);
    });
    renderDeckList();
  });

  els.deckList.addEventListener('click', (event) => {
    const button = event.target.closest('[data-deck-id]');
    if (!button) return;
    const deck = findDeck(button.dataset.deckId);
    if (deck) selectDeck(deck);
  });

  const openFilePicker = () => els.fileInput.click();
  els.uploadBtn.addEventListener('click', openFilePicker);
  els.emptyUpload.addEventListener('click', openFilePicker);
  els.fileInput.addEventListener('change', async () => {
    const files = Array.from(els.fileInput.files || []);
    els.fileInput.value = '';
    await addFiles(files);
  });

  els.threshold.addEventListener('input', () => {
    state.threshold = Number(els.threshold.value);
    els.thresholdValue.textContent = String(state.threshold);
    try {
      classifyCurrent();
    } catch (error) {
      showFatal(error.message);
    }
  });

  els.metricToggle.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-metric]');
    if (!button) return;
    state.metric = button.dataset.metric;
    els.thresholdUnit.textContent = state.metric === 'cards' ? '种' : '张';
    $$('#metric-toggle button').forEach((item) => {
      item.classList.toggle('active', item === button);
    });
    try {
      classifyCurrent();
    } catch (error) {
      showFatal(error.message);
    }
  });

  els.reclassifyBtn.addEventListener('click', () => {
    try {
      classifyCurrent();
      toast('已按当前阈值重新判定');
    } catch (error) {
      showFatal(error.message);
    }
  });

  els.seriesList.addEventListener('click', (event) => {
    const row = event.target.closest('[data-series]');
    if (!row) return;
    setSeriesFilter(row.dataset.series);
  });

  els.winnersList.addEventListener('click', (event) => {
    const row = event.target.closest('[data-series]');
    if (!row) return;
    setSeriesFilter(row.dataset.series);
  });

  els.cardFilter.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-filter]');
    if (!button) return;
    state.cardFilter = button.dataset.filter;
    state.seriesFilter = null;
    $$('#card-filter button').forEach((item) => {
      item.classList.toggle('active', item === button);
    });
    renderCards();
  });

  els.cardSearch.addEventListener('input', () => {
    state.cardSearch = els.cardSearch.value;
    renderCards();
  });

  els.clearFilter.addEventListener('click', () => {
    state.seriesFilter = null;
    renderSeries(state.result?.series || []);
    renderCards();
  });

  els.cardBody.addEventListener('click', (event) => {
    const row = event.target.closest('tr.card-main');
    if (!row) return;
    const id = Number(row.dataset.id);
    if (state.expanded.has(id)) state.expanded.delete(id);
    else state.expanded.add(id);
    renderCards();
  });

  els.cardBody.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const row = event.target.closest('tr.card-main');
    if (!row) return;
    event.preventDefault();
    const id = Number(row.dataset.id);
    if (state.expanded.has(id)) state.expanded.delete(id);
    else state.expanded.add(id);
    renderCards();
  });

  els.exportBtn.addEventListener('click', exportJson);

  document.addEventListener('dragover', (event) => {
    if (![...(event.dataTransfer?.types || [])].includes('Files')) return;
    event.preventDefault();
    els.dropOverlay.classList.remove('hidden');
  });
  document.addEventListener('dragleave', (event) => {
    if (event.relatedTarget === null) els.dropOverlay.classList.add('hidden');
  });
  document.addEventListener('drop', async (event) => {
    event.preventDefault();
    els.dropOverlay.classList.add('hidden');
    await addFiles(Array.from(event.dataTransfer?.files || []));
  });
}

/* ------------------------------------------------------------------------- */
/* upload / export                                                           */
/* ------------------------------------------------------------------------- */
function parseYdkText(text) {
  const sections = { main: [], extra: [], side: [] };
  let section = 'main';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const low = line.toLowerCase();
    if (low.startsWith('#main')) {
      section = 'main';
      continue;
    }
    if (low.startsWith('#extra')) {
      section = 'extra';
      continue;
    }
    if (low.startsWith('!side')) {
      section = 'side';
      continue;
    }
    if (line.startsWith('#') || line.startsWith('!')) continue;
    if (/^\d+$/.test(line)) sections[section].push(Number(line));
  }
  return sections;
}

async function addFiles(files) {
  const ydkFiles = files.filter((file) => file.name.toLowerCase().endsWith('.ydk'));
  if (!ydkFiles.length) {
    toast('请选择 .ydk 格式的卡组文件');
    return;
  }
  const added = [];
  for (const file of ydkFiles) {
    try {
      const text = await file.text();
      const sections = parseYdkText(text);
      const baseName = file.name.replace(/\.ydk$/i, '');
      const deck = {
        id: `upload:${baseName}:${Date.now()}:${added.length}`,
        name: baseName,
        path: file.name,
        source: 'upload',
        ...sections,
      };
      state.uploads.unshift(deck);
      added.push(deck);
    } catch (error) {
      toast(`读取 ${file.name} 失败：${error.message}`);
    }
  }
  renderDeckList();
  if (added.length) {
    state.source = 'all';
    $$('#source-tabs button').forEach((button) => {
      button.classList.toggle('active', button.dataset.source === 'all');
    });
    await selectDeck(added[0]);
    toast(`已导入 ${added.length} 个卡组`);
  }
}

function exportJson() {
  if (!state.result || !state.deck) {
    toast('还没有可导出的判定结果');
    return;
  }
  const payload = {
    exportedAt: new Date().toISOString(),
    classifier: 'deck-pie-core wasm',
    threshold: state.threshold,
    metric: state.metric,
    deck: {
      id: state.deck.id,
      name: state.deck.name,
      path: state.deck.path,
    },
    missing_cards: state.missing,
    result: state.result,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  const safeName = (state.deck.name || 'deck').replace(/[\\/:*?"<>|]/g, '_');
  anchor.href = url;
  anchor.download = `${safeName}.classification.json`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
  toast('已导出判定结果');
}

/* ------------------------------------------------------------------------- */
/* boot                                                                      */
/* ------------------------------------------------------------------------- */
async function boot() {
  bindEvents();
  try {
    await initWasm();
  } catch (error) {
    showFatal(`WASM 初始化失败：${error.message}`);
    return;
  }

  try {
    await initServer();
  } catch (error) {
    els.emptyState.classList.add('hidden');
    els.deckView.classList.add('hidden');
    showFatal(`服务器未连接：${error.message}。请启动 server.py 后刷新。`);
    return;
  }

  renderDeckList();
  if (!state.serverDecks.length) {
    els.emptyState.classList.remove('hidden');
    return;
  }

  const wanted = new URLSearchParams(location.search).get('deck');
  const initial = state.serverDecks.find((deck) => deck.id === wanted) || state.serverDecks[0];
  await selectDeck(initial);
}

boot();
