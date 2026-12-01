import * as pdfjs from '../vendor/pdf.min.mjs';
import { parseReceiptPdf } from './parser.js';
import { CATEGORIES, CAT_BY_ID, categorize } from './categories.js';

pdfjs.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdf.worker.min.mjs', import.meta.url).href;

// The dev build is served under /dev/ on the same origin as prod → keep its data separate.
const IS_DEV = /\/dev\//.test(location.pathname) || ['localhost', '127.0.0.1'].includes(location.hostname);
const NS = IS_DEV ? 'basket.dev.' : 'basket.';
const LS_RECEIPTS = NS + 'receipts.v1';
const LS_OVERRIDES = NS + 'overrides.v1';
if (IS_DEV) document.documentElement.classList.add('is-dev');

// ---------------- storage ----------------
const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const save = (k, v) => localStorage.setItem(k, JSON.stringify(v));
let receipts = load(LS_RECEIPTS, []);
let overrides = load(LS_OVERRIDES, {});
let currentId = null;

// ---------------- helpers ----------------
const $ = (s) => document.querySelector(s);
const fmt = (n) => '₪' + (Math.round(n * 100) / 100).toLocaleString('he-IL', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmt0 = (n) => '₪' + Math.round(n).toLocaleString('he-IL');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const HEB_MONTHS = ['ינו׳', 'פבר׳', 'מרץ', 'אפר׳', 'מאי', 'יוני', 'יולי', 'אוג׳', 'ספט׳', 'אוק׳', 'נוב׳', 'דצמ׳'];
const fmtDate = (iso) => { if (!iso) return ''; const [y, m, d] = iso.split('-'); return `${d}/${m}/${y}`; };

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), 2200);
}

function breakdown(items) {
  const totals = {};
  for (const it of items) {
    const c = categorize(it, overrides);
    totals[c] = (totals[c] || 0) + it.price;
  }
  const sum = Object.values(totals).reduce((a, b) => a + b, 0);
  return Object.entries(totals)
    .map(([id, v]) => ({ ...CAT_BY_ID[id], value: v, pct: sum ? v / sum : 0 }))
    .sort((a, b) => b.value - a.value);
}

// ---------------- intake ----------------
/**
 * Map known receipt-viewer links to a direct PDF URL.
 * Pairzon HTML viewer: https://<chain>.pairzon.com/<uuid>.html?id=<receiptId>&p=<chainId>
 *   → https://pdf.pairzon.com/pdf/<receiptId>/<chainId>
 */
export function normalizeReceiptUrl(raw) {
  let u;
  try { u = new URL(raw.trim()); } catch { return raw.trim(); }
  if (/(^|\.)pairzon\.com$/i.test(u.hostname) && u.hostname !== 'pdf.pairzon.com') {
    const id = u.searchParams.get('id');
    const p = u.searchParams.get('p');
    if (id && p) return `https://pdf.pairzon.com/pdf/${encodeURIComponent(id)}/${encodeURIComponent(p)}`;
  }
  return u.href;
}

async function fetchPdf(rawUrl) {
  const url = normalizeReceiptUrl(rawUrl);
  const res = await fetch(url, { mode: 'cors' });
  if (!res.ok) throw new Error(`השרת החזיר שגיאה (${res.status})`);
  const buf = new Uint8Array(await res.arrayBuffer());
  if (String.fromCharCode(...buf.slice(0, 4)) !== '%PDF') throw new Error('הקישור לא מחזיר קובץ PDF של קבלה');
  return buf;
}

async function analyze(data, source) {
  const parsed = await parseReceiptPdf(pdfjs, data);
  if (!parsed.items.length) throw new Error('לא הצלחתי לזהות מוצרים בקבלה הזו. אפשר לשלוח לי אותה ואוסיף תמיכה.');
  const key = parsed.meta.orderId || parsed.meta.invoice ? `${parsed.meta.store}|${parsed.meta.orderId || ''}|${parsed.meta.invoice || ''}|${parsed.meta.date || ''}` : source;
  const existing = receipts.find((r) => r.key === key);
  const rec = {
    id: existing?.id || crypto.randomUUID(),
    key,
    source,
    addedAt: existing?.addedAt || new Date().toISOString(),
    meta: parsed.meta,
    items: parsed.items,
    itemsSum: parsed.itemsSum,
  };
  receipts = [rec, ...receipts.filter((r) => r.id !== rec.id)];
  save(LS_RECEIPTS, receipts);
  toast(existing ? 'הקבלה כבר הייתה שמורה – עודכנה' : 'הקבלה נשמרה בהיסטוריה');
  return rec;
}

async function runIntake(getData, source) {
  const btn = $('#analyze-btn');
  const err = $('#intake-error');
  err.hidden = true;
  btn.classList.add('loading');
  btn.disabled = true;
  try {
    const data = await getData();
    const rec = await analyze(data, source);
    showReceipt(rec.id);
  } catch (e) {
    console.error(e);
    err.textContent = e instanceof TypeError
      ? 'לא הצלחתי להוריד את הקבלה מהקישור (ייתכן שהשרת חוסם גישה מהדפדפן). נסו להוריד את ה‑PDF ולהעלות אותו.'
      : e.message;
    err.hidden = false;
  } finally {
    btn.classList.remove('loading');
    btn.disabled = false;
  }
}

$('#url-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const url = $('#receipt-url').value.trim();
  if (url) runIntake(() => fetchPdf(url), url);
});
$('#paste-btn').addEventListener('click', async () => {
  try {
    const txt = (await navigator.clipboard.readText()).trim();
    const m = txt.match(/https?:\/\/\S+/);
    if (!m) return toast('לא נמצא קישור בלוח');
    $('#receipt-url').value = m[0];
    runIntake(() => fetchPdf(m[0]), m[0]);
  } catch { toast('אין הרשאה לקרוא מהלוח – הדביקו ידנית'); }
});
$('#pdf-file').addEventListener('change', (e) => {
  const f = e.target.files[0];
  if (!f) return;
  runIntake(async () => new Uint8Array(await f.arrayBuffer()), `file:${f.name}`);
  e.target.value = '';
});

// ---------------- receipt view ----------------
let hotCat = null;

function showReceipt(id) {
  const rec = receipts.find((r) => r.id === id);
  if (!rec) return;
  currentId = id;
  hotCat = null;
  switchView('analyze');
  $('#empty-state').hidden = true;
  $('#result').hidden = false;
  if (rec.source && !rec.source.startsWith('file:')) $('#receipt-url').value = rec.source;
  renderReceipt();
}

function renderReceipt() {
  const rec = receipts.find((r) => r.id === currentId);
  if (!rec) return;
  const m = rec.meta;
  $('#r-store').textContent = m.store || 'קבלה';
  $('#r-sub').textContent = [m.branch && `סניף ${m.branch}`, m.date && fmtDate(m.date), m.time, `${rec.items.length} שורות`].filter(Boolean).join(' · ');
  const total = m.total ?? rec.itemsSum;
  $('#r-total').textContent = fmt(total);
  const diff = Math.abs((m.total ?? rec.itemsSum) - rec.itemsSum);
  const chk = $('#r-check');
  chk.classList.toggle('warn', diff > 0.05);
  chk.textContent = diff > 0.05 ? `סכום המוצרים ${fmt(rec.itemsSum)} – פער ${fmt(diff)}` : '✓ סכום המוצרים תואם לקבלה';

  const parts = breakdown(rec.items);
  renderDonut(parts, rec.itemsSum);
  renderLegend(parts);
  renderItems(rec, parts);
}

function arcPath(cx, cy, r0, r1, a0, a1) {
  const p = (r, a) => [cx + r * Math.sin(a), cy - r * Math.cos(a)];
  const large = a1 - a0 > Math.PI ? 1 : 0;
  const [x0, y0] = p(r1, a0), [x1, y1] = p(r1, a1), [x2, y2] = p(r0, a1), [x3, y3] = p(r0, a0);
  return `M${x0},${y0} A${r1},${r1} 0 ${large} 1 ${x1},${y1} L${x2},${y2} A${r0},${r0} 0 ${large} 0 ${x3},${y3} Z`;
}

function renderDonut(parts, sum) {
  const svg = $('#donut');
  const gap = parts.length > 1 ? 0.012 : 0;
  let a = 0;
  svg.innerHTML = parts.map((p) => {
    const span = p.pct * Math.PI * 2;
    const a0 = a + gap, a1 = Math.max(a + span - gap, a0 + 0.001);
    a += span;
    const d = span >= Math.PI * 2 - 1e-6 ? arcPath(100, 100, 62, 96, 0, Math.PI * 2 - 0.0001) : arcPath(100, 100, 62, 96, a0, a1);
    return `<path d="${d}" fill="${p.color}" data-cat="${p.id}"><title>${esc(p.name)} ${fmt(p.value)}</title></path>`;
  }).join('');
  svg.querySelectorAll('path').forEach((el) => {
    el.addEventListener('mouseenter', () => setHot(el.dataset.cat));
    el.addEventListener('mouseleave', () => setHot(null));
    el.addEventListener('click', () => scrollToGroup(el.dataset.cat));
  });
  svg.dataset.sum = sum;
  setHot(null);
}

function setHot(cat) {
  hotCat = cat;
  const rec = receipts.find((r) => r.id === currentId);
  const parts = breakdown(rec.items);
  const p = parts.find((x) => x.id === cat);
  $('#donut-label').textContent = p ? `${p.emoji} ${p.name}` : 'כל הקטגוריות';
  $('#donut-value').textContent = p ? `${Math.round(p.pct * 1000) / 10}%` : fmt(rec.itemsSum);
  document.querySelectorAll('#donut path').forEach((el) => {
    el.classList.toggle('hot', el.dataset.cat === cat);
    el.classList.toggle('dim', !!cat && el.dataset.cat !== cat);
  });
  document.querySelectorAll('#legend li').forEach((li) => li.classList.toggle('hot', li.dataset.cat === cat));
}

function renderLegend(parts) {
  const max = parts[0]?.value || 1;
  $('#legend').innerHTML = parts.map((p) => `
    <li data-cat="${p.id}">
      <span class="emo">${p.emoji}</span>
      <span class="nm">${esc(p.name)}<span class="bar"><i style="width:${(p.value / max) * 100}%;background:${p.color}"></i></span></span>
      <span class="amt">${fmt(p.value)}</span>
      <span class="pct">${(p.pct * 100).toFixed(1)}%</span>
    </li>`).join('');
  $('#legend').querySelectorAll('li').forEach((li) => {
    li.addEventListener('mouseenter', () => setHot(li.dataset.cat));
    li.addEventListener('mouseleave', () => setHot(null));
    li.addEventListener('click', () => scrollToGroup(li.dataset.cat));
  });
}

function scrollToGroup(cat) {
  document.getElementById(`group-${cat}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

const catOptions = (sel) => CATEGORIES.map((c) => `<option value="${c.id}"${c.id === sel ? ' selected' : ''}>${c.emoji} ${esc(c.name)}</option>`).join('');

function renderItems(rec, parts) {
  const groups = parts.map((p) => {
    const items = rec.items.filter((it) => categorize(it, overrides) === p.id);
    return `
      <div class="group" id="group-${p.id}">
        <div class="group-head"><span class="sw" style="background:${p.color}"></span>${p.emoji} ${esc(p.name)}<span class="sum">${fmt(p.value)}</span></div>
        ${items.map((it) => `
          <div class="item" data-id="${esc(it.id)}">
            <span class="nm">${esc(it.name)}${it.promo ? `<span class="promo">${esc(it.promo)}</span>` : ''}</span>
            <span class="qty">${it.unit === 'ק"ג' ? `${it.qty} ק"ג` : `× ${it.qty}`}</span>
            <span class="price">${fmt(it.price)}</span>
            <select aria-label="קטגוריה עבור ${esc(it.name)}" data-code="${esc(it.code)}">${catOptions(p.id)}</select>
          </div>`).join('')}
      </div>`;
  }).join('');
  $('#item-groups').innerHTML = groups;
  $('#item-groups').querySelectorAll('select').forEach((sel) => {
    sel.addEventListener('change', () => {
      const row = sel.closest('.item');
      overrides['code:' + sel.dataset.code] = sel.value;
      save(LS_OVERRIDES, overrides);
      toast(`נשמר: המוצר ישויך תמיד ל"${CAT_BY_ID[sel.value].name}"`);
      renderReceipt();
      const moved = document.querySelector(`.item[data-id="${CSS.escape(row.dataset.id)}"]`);
      moved?.classList.add('flash');
    });
  });
}

$('#delete-receipt').addEventListener('click', () => {
  if (!currentId || !confirm('למחוק את הקבלה מההיסטוריה?')) return;
  receipts = receipts.filter((r) => r.id !== currentId);
  save(LS_RECEIPTS, receipts);
  currentId = null;
  $('#result').hidden = true;
  $('#empty-state').hidden = false;
  toast('הקבלה נמחקה');
});

// ---------------- CSV ----------------
function downloadCsv(rows, name) {
  const csv = '\uFEFF' + rows.map((r) => r.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
const csvHeader = ['תאריך', 'רשת', 'סניף', 'ברקוד', 'מוצר', 'כמות', 'יחידה', 'מחיר', 'קטגוריה'];
const csvRows = (rec) => rec.items.map((it) => [rec.meta.date, rec.meta.store, rec.meta.branch, it.code, it.name, it.qty, it.unit, it.price, CAT_BY_ID[categorize(it, overrides)].name]);

$('#export-receipt').addEventListener('click', () => {
  const rec = receipts.find((r) => r.id === currentId);
  if (rec) downloadCsv([csvHeader, ...csvRows(rec)], `receipt-${rec.meta.date || 'export'}.csv`);
});
$('#export-all').addEventListener('click', () => {
  downloadCsv([csvHeader, ...receipts.flatMap(csvRows)], 'all-receipts.csv');
});

// ---------------- trends ----------------
let monthMode = 'amount';

function renderTrends() {
  const has = receipts.length > 0;
  $('#trends-empty').hidden = has;
  $('#trends-body').hidden = !has;
  if (!has) return;

  const allItems = receipts.flatMap((r) => r.items);
  const total = receipts.reduce((s, r) => s + r.itemsSum, 0);
  const months = {};
  for (const r of receipts) {
    const k = (r.meta.date || r.addedAt).slice(0, 7);
    (months[k] ||= []).push(r);
  }
  const monthKeys = Object.keys(months).sort();
  $('#k-total').textContent = fmt0(total);
  $('#k-count').textContent = receipts.length;
  $('#k-avg').textContent = fmt0(total / receipts.length);
  $('#k-month').textContent = fmt0(total / monthKeys.length);

  // Monthly stacked bars
  const monthData = monthKeys.map((k) => ({ k, parts: breakdown(months[k].flatMap((r) => r.items)), sum: months[k].reduce((s, r) => s + r.itemsSum, 0) }));
  const maxSum = Math.max(...monthData.map((m) => m.sum));
  const order = breakdown(allItems).map((p) => p.id);
  $('#month-chart').innerHTML = monthData.map((m) => {
    const h = monthMode === 'pct' ? 100 : (m.sum / maxSum) * 100;
    const segs = [...m.parts].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id))
      .map((p) => `<i style="height:${p.pct * 100}%;background:${p.color}" title="${esc(p.name)}: ${fmt(p.value)} (${(p.pct * 100).toFixed(1)}%)"></i>`).join('');
    const [y, mo] = m.k.split('-');
    return `<div class="mcol"><span class="mval">${fmt0(m.sum)}</span><div class="mstack"><div class="mstack-inner" style="height:${h}%">${segs}</div></div><span class="mlabel">${HEB_MONTHS[+mo - 1]} ${y.slice(2)}</span></div>`;
  }).join('');
  const all = breakdown(allItems);
  $('#month-legend').innerHTML = all.map((p) => `<li><i style="background:${p.color}"></i>${esc(p.name)}</li>`).join('');

  const max = all[0]?.value || 1;
  $('#all-bars').innerHTML = all.map((p) => `
    <li><span>${p.emoji} ${esc(p.name)}</span>
      <span class="track"><i style="width:${(p.value / max) * 100}%;background:${p.color}"></i></span>
      <span class="v">${fmt0(p.value)} · ${(p.pct * 100).toFixed(1)}%</span></li>`).join('');
}

$('#month-mode').addEventListener('click', (e) => {
  const b = e.target.closest('.seg-btn');
  if (!b) return;
  monthMode = b.dataset.mode;
  document.querySelectorAll('#month-mode .seg-btn').forEach((x) => x.classList.toggle('active', x === b));
  renderTrends();
});

// ---------------- history ----------------
function renderHistory() {
  $('#history-empty').hidden = receipts.length > 0;
  $('#history-tools').hidden = receipts.length === 0;
  const sorted = [...receipts].sort((a, b) => (b.meta.date || b.addedAt).localeCompare(a.meta.date || a.addedAt));
  $('#history-list').innerHTML = sorted.map((r) => {
    const parts = breakdown(r.items);
    return `<li data-id="${r.id}">
      <span class="h-title">${esc(r.meta.store || 'קבלה')}${r.meta.branch ? ` · ${esc(r.meta.branch)}` : ''}</span>
      <span class="h-side">
        <span class="h-amt">${fmt(r.meta.total ?? r.itemsSum)}</span>
        <span class="h-actions">
          <button type="button" class="icon-btn" data-act="download" title="הורדת הרשימה (CSV)" aria-label="הורדת הרשימה">⬇</button>
          <button type="button" class="icon-btn danger" data-act="delete" title="מחיקה מההיסטוריה" aria-label="מחיקה מההיסטוריה">🗑</button>
        </span>
      </span>
      <span class="h-sub">${fmtDate(r.meta.date)} · ${r.items.length} שורות · ${parts[0] ? `הכי הרבה: ${esc(parts[0].name)}` : ''}</span>
      <span class="h-strip">${parts.map((p) => `<i style="flex:${p.value};background:${p.color}"></i>`).join('')}</span>
    </li>`;
  }).join('');
  $('#history-list').querySelectorAll('li').forEach((li) => li.addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    const rec = receipts.find((r) => r.id === li.dataset.id);
    if (!rec) return;
    if (act === 'download') {
      downloadCsv([csvHeader, ...csvRows(rec)], `receipt-${rec.meta.date || 'export'}.csv`);
    } else if (act === 'delete') {
      if (!confirm(`למחוק את הקבלה מ‑${fmtDate(rec.meta.date) || 'ההיסטוריה'}?`)) return;
      receipts = receipts.filter((r) => r.id !== rec.id);
      save(LS_RECEIPTS, receipts);
      if (currentId === rec.id) { currentId = null; $('#result').hidden = true; $('#empty-state').hidden = false; }
      toast('הקבלה נמחקה');
      renderHistory();
    } else {
      showReceipt(rec.id);
    }
  }));
}
$('#history-export').addEventListener('click', () => downloadCsv([csvHeader, ...receipts.flatMap(csvRows)], 'all-receipts.csv'));

// ---------------- navigation ----------------
function switchView(name) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.view === name));
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${name}`));
  if (name === 'trends') renderTrends();
  if (name === 'history') renderHistory();
}
document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => switchView(t.dataset.view)));

// ---------------- boot ----------------
fetch('version.json', { cache: 'no-store' })
  .then((r) => (r.ok ? r.json() : null))
  .then((v) => { if (v?.version) $('#app-version').textContent = `גרסה ${v.version}`; })
  .catch(() => {});

const qsUrl = new URLSearchParams(location.search).get('url');
if (qsUrl) {
  $('#receipt-url').value = qsUrl;
  runIntake(() => fetchPdf(qsUrl), qsUrl);
} else if (receipts.length) {
  showReceipt(receipts[0].id);
}
