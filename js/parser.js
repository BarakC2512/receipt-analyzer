/**
 * Receipt PDF parser.
 *
 * Pairzon receipts embed a "Cousine" font whose ToUnicode table is deliberately
 * scrambled (it injects decoy strings such as "מסמך ממוחשב" / "אושר עד"), so normal
 * text extraction returns garbage. Instead we read the raw glyph IDs from the
 * content stream (pdf.js exposes them as `originalCharCode`) and map them back
 * to Unicode using the font's glyph order:
 *   - glyph IDs below 0x60 are ASCII shifted by 0x1D (space = gid 3)
 *   - glyph IDs 0x8C6..0x8E0 are the Hebrew letters א..ת (incl. final forms)
 * If a receipt doesn't use this font, we fall back to the regular unicode value.
 */

const HEB_START = 0x8c6;
const HEB_END = 0x8e0;

function decodeGlyph(glyph, obfuscated) {
  if (!obfuscated) return glyph.unicode || '';
  const c = glyph.originalCharCode;
  if (c < 0x60) return String.fromCharCode(c + 0x1d);
  if (c >= HEB_START && c <= HEB_END) return String.fromCharCode(c - HEB_START + 0x5d0);
  if (c === 0x185) return '♥';
  return glyph.unicode || '';
}

const MIRROR = { '(': ')', ')': '(', '[': ']', ']': '[', '<': '>', '>': '<' };
const LTR_RUN = /[%]?[0-9A-Za-z@][0-9A-Za-z@.,/:_\-]*[0-9A-Za-z]%?|[0-9A-Za-z]%?/g;

/** Convert a visual (left-to-right painted) string to logical order for RTL text. */
export function visualToLogical(s) {
  if (!/[\u0590-\u05FF]/.test(s)) return s.trim();
  const rev = [...s].reverse().map((ch) => MIRROR[ch] || ch).join('');
  return rev.replace(LTR_RUN, (m) => [...m].reverse().join('')).trim();
}

/** Extract positioned text runs from every page. */
async function extractRuns(pdfjs, doc) {
  const runs = [];
  let yOffset = 0;
  for (let pn = 1; pn <= doc.numPages; pn++) {
    const page = await doc.getPage(pn);
    const view = page.view; // [x0, y0, x1, y1]
    const pageHeight = (view[3] - view[1]) * 2; // generous gap between pages
    const ops = await page.getOperatorList();
    let tm = [1, 0, 0, 1, 0, 0];
    let lineStart = [0, 0];
    let leading = 0;
    let fontName = '';
    for (let i = 0; i < ops.fnArray.length; i++) {
      const fn = ops.fnArray[i];
      const args = ops.argsArray[i];
      switch (fn) {
        case pdfjs.OPS.beginText:
          tm = [1, 0, 0, 1, 0, 0];
          lineStart = [0, 0];
          break;
        case pdfjs.OPS.setTextMatrix:
          tm = Array.from(args.length === 6 ? args : args[0]);
          lineStart = [tm[4], tm[5]];
          break;
        case pdfjs.OPS.moveText:
          lineStart = [lineStart[0] + args[0] * tm[0], lineStart[1] + args[1] * tm[3]];
          tm = [tm[0], tm[1], tm[2], tm[3], lineStart[0], lineStart[1]];
          break;
        case pdfjs.OPS.setLeadingMoveText:
          leading = -args[1];
          lineStart = [lineStart[0] + args[0] * tm[0], lineStart[1] + args[1] * tm[3]];
          tm = [tm[0], tm[1], tm[2], tm[3], lineStart[0], lineStart[1]];
          break;
        case pdfjs.OPS.setLeading:
          leading = args[0];
          break;
        case pdfjs.OPS.nextLine:
          lineStart = [lineStart[0], lineStart[1] - leading * tm[3]];
          tm = [tm[0], tm[1], tm[2], tm[3], lineStart[0], lineStart[1]];
          break;
        case pdfjs.OPS.setFont:
          fontName = String(args[0] || '');
          break;
        case pdfjs.OPS.showText:
        case pdfjs.OPS.showSpacedText: {
          const glyphs = args[0].filter((g) => typeof g === 'object' && g);
          if (!glyphs.length) break;
          const obfuscated = glyphs.some((g) => g.originalCharCode >= HEB_START && g.originalCharCode <= HEB_END)
            || glyphs.some((g) => g.originalCharCode < 0x20);
          const visual = glyphs.map((g) => decodeGlyph(g, obfuscated)).join('');
          const size = Math.abs(tm[0]) || 1;
          runs.push({
            page: pn,
            x: tm[4],
            y: yOffset + Math.abs(tm[5]),
            size,
            visual,
            text: visualToLogical(visual),
            font: fontName,
          });
          const width = glyphs.reduce((w, g) => w + (g.width || 600), 0) / 1000 * size;
          tm = [...tm];
          tm[4] += width;
          break;
        }
        default:
          break;
      }
    }
    yOffset += pageHeight;
  }
  return runs;
}

/** Group runs that share a baseline into visual lines (sorted top→bottom). */
function groupLines(runs, tol = 2.5) {
  const sorted = [...runs].sort((a, b) => a.y - b.y || a.x - b.x);
  const lines = [];
  for (const r of sorted) {
    const line = lines.find((l) => l.page === r.page && Math.abs(l.y - r.y) <= tol);
    if (line) line.runs.push(r);
    else lines.push({ page: r.page, y: r.y, runs: [r] });
  }
  for (const l of lines) {
    l.runs.sort((a, b) => a.x - b.x);
    l.text = visualToLogical(l.runs.map((r) => r.visual).join(' '));
  }
  return lines;
}

const num = (s) => {
  const m = String(s).replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
  return m ? parseFloat(m[0]) : NaN;
};

/**
 * Parse a receipt PDF.
 * @param {object} pdfjs - the pdf.js module
 * @param {Uint8Array} data - raw PDF bytes
 */
export async function parseReceiptPdf(pdfjs, data) {
  const doc = await pdfjs.getDocument({ data, isEvalSupported: false }).promise;
  const runs = await extractRuns(pdfjs, doc);
  const lines = groupLines(runs);
  const fullText = lines.map((l) => l.text).join('\n');

  // ---- Header / meta ----
  const meta = {};
  const dateM = fullText.match(/(\d{2})\/(\d{2})\/(\d{4})/);
  if (dateM) meta.date = `${dateM[3]}-${dateM[2]}-${dateM[1]}`;
  const timeM = fullText.match(/שעה\s*:?\s*(\d{1,2}:\d{2})/);
  if (timeM) meta.time = timeM[1];
  const branchM = fullText.match(/סניף\s*:\s*([^\n]+)/);
  if (branchM) meta.branch = branchM[1].trim();
  const orderM = fullText.match(/orderId[\s\S]{0,40}?@?(\d{5,})|@(\d{5,})/);
  if (orderM) meta.orderId = orderM[1] || orderM[2];
  const invM = fullText.match(/חשבונית\s+קבלה\s*:\s*(\d+)/);
  if (invM) meta.invoice = invM[1];

  // Store / chain name: the large title, or the first company line ("בע"מ").
  const titleRun = runs.filter((r) => r.page === 1 && /[\u0590-\u05FF]/.test(r.text))
    .sort((a, b) => b.size - a.size)[0];
  const companyLine = lines.find((l) => /בע"מ/.test(l.text));
  meta.store = titleRun && titleRun.size > 16 ? titleRun.text : companyLine ? companyLine.text : '';
  if (companyLine) meta.company = companyLine.text;

  const payLine = lines.find((l) => /לתשלום/.test(l.text));
  if (payLine) {
    const big = payLine.runs.map((r) => num(r.text)).filter((n) => !isNaN(n));
    if (big.length) meta.total = Math.max(...big);
  }
  const vatM = fullText.match(/(?<!לפני )מע"מ\s*:\s*(\d+\.\d{2})/);
  if (vatM) meta.vat = parseFloat(vatM[1]);

  // ---- Items ----
  // Column boundaries derived from the header row ("קוד פריט | תאור | כמות | מחיר").
  const header = lines.find((l) => /מחיר/.test(l.text) && /תאור|תיאור/.test(l.text));
  const endLine = lines.find((l) => /^=+$/.test(l.text.replace(/\s/g, '')) || /לתשלום|סכום לפני/.test(l.text));
  const startY = header ? header.y : -Infinity;
  const endY = endLine ? endLine.y : Infinity;

  let priceMaxX = 110, qtyMaxX = 190, codeMinX = 300;
  if (header) {
    const hx = (re) => header.runs.find((r) => re.test(r.text));
    const qty = hx(/כמות/), desc = hx(/תאור|תיאור/), code = hx(/קוד|פריט/);
    if (qty) priceMaxX = qty.x - 5;
    if (qty && desc) qtyMaxX = (qty.x + desc.x) / 2;
    if (code) codeMinX = code.x - 60;
  }

  const isFooter = (r) => /תודה|pairzon|♥/i.test(r.text) || r.size < 12;
  const body = runs.filter((r) => r.y > startY + 1 && r.y < endY - 1 && !/^-+$/.test(r.text) && !isFooter(r));
  const isCode = (r) => r.x >= codeMinX && /^\d{4,14}$/.test(r.text);
  const codes = body.filter(isCode).sort((a, b) => a.y - b.y);
  const used = new Set(codes);

  const items = codes.map((c) => ({ anchor: c, code: c.text, page: c.page, y: c.y, desc: [], price: NaN, qty: null, unit: '' }));

  // Assign each remaining run to the nearest item anchor (within a window).
  const WINDOW = 13;
  const loose = [];
  for (const r of body) {
    if (used.has(r)) continue;
    let best = null, bestD = Infinity;
    for (const it of items) {
      if (it.page !== r.page) continue;
      const d = Math.abs(r.y - it.y);
      if (d < bestD) { bestD = d; best = it; }
    }
    if (best && bestD <= WINDOW) {
      if (r.x < priceMaxX && /^-?\d+\.\d{2}-?$/.test(r.text)) best.price = num(r.text) * (/-/.test(r.text) ? -1 : 1);
      else if (r.x < qtyMaxX && /^\d+(\.\d+)?$/.test(r.text)) best.qty = num(r.text);
      else if (r.x < qtyMaxX && /ק"ג|גרם|יח/.test(r.text)) best.unit = r.text;
      else if (r.x >= qtyMaxX) best.desc.push(r);
      else loose.push(r);
    } else loose.push(r);
  }

  // Loose lines between items = promotions / discounts.
  const promos = [];
  for (const r of loose) {
    const prev = [...items].reverse().find((it) => it.page === r.page ? it.y < r.y : it.page < r.page);
    if (r.x < priceMaxX && /^-?\d+\.\d{2}-?$/.test(r.text)) {
      // Standalone negative amount → discount line for previous item
      const v = num(r.text) * (/-/.test(r.text) ? -1 : 1);
      if (prev && v < 0) { prev.discount = (prev.discount || 0) + v; continue; }
      // Price printed at the bottom of a page while the item continues on the next page
      const next = items.find((it) => it.page === r.page + 1 && isNaN(it.price));
      if (next && next === items.find((it) => it.page === r.page + 1)) { next.price = v; continue; }
      continue;
    }
    // Weight that spilled onto the next page (item split across a page break)
    if (r.x < qtyMaxX && /^\d+(\.\d+)?$/.test(r.text)) {
      const orphan = items.find((it) => it.page === r.page - 1 && it.qty == null && it === items.filter((x) => x.page === r.page - 1).slice(-1)[0]);
      if (orphan) { orphan.qty = num(r.text); continue; }
    }
    if (r.x < qtyMaxX && /ק"ג/.test(r.text)) {
      const orphan = items.find((it) => it.page === r.page - 1 && !it.unit && it === items.filter((x) => x.page === r.page - 1).slice(-1)[0]);
      if (orphan) { orphan.unit = r.text; continue; }
    }
    if (/[\u0590-\u05FF]/.test(r.text) || /\d\s*ב\s*\d/.test(r.text)) promos.push({ text: r.text, after: prev ? prev.code : null });
  }

  const result = items.map((it, i) => {
    const desc = it.desc.sort((a, b) => a.y - b.y).map((r) => r.text).join(' ')
      .replace(/%(\d+(?:\.\d+)?)/g, '$1%').replace(/\s+/g, ' ').trim();
    const promo = promos.filter((p) => p.after === it.code && items.findIndex((x) => x.code === p.after) === i).map((p) => p.text);
    const weighted = /ק"ג/.test(it.unit) || (it.qty != null && !Number.isInteger(it.qty));
    return {
      id: `${it.code}-${i}`,
      code: it.code,
      name: desc,
      qty: it.qty ?? 1,
      unit: weighted ? 'ק"ג' : 'יח\'',
      price: Math.round(((isNaN(it.price) ? 0 : it.price) + (it.discount || 0)) * 100) / 100,
      promo: promo.join(' · '),
    };
  });

  const itemsSum = Math.round(result.reduce((s, it) => s + it.price, 0) * 100) / 100;
  return { meta, items: result, itemsSum, rawText: fullText };
}
