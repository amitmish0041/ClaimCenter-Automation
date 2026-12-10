/**
 * helpers/smartComm/pdfOcrService.js
 * OCR for PDFs whose printed wording is drawn as graphics, not text (CONFIRMED 2026-10-17/19: DIG47 draws its form as
 * images, DIG2118 as 1,881 vector shapes — the text layer holds only the filled-in values, so every fixed-wording check
 * came back "not in the PDF"). Uses Windows' own PDF renderer and OCR engine through ocr/ocr-pdf.ps1 — nothing to
 * install, about 1.5 s per page. Anything that goes wrong (not Windows, no OCR language, timeout) returns null and the
 * caller keeps its result as it was: OCR can only confirm wording, never fail it.
 */
'use strict';
const path = require('path');
const { execFile } = require('child_process');

const SCRIPT = path.join(__dirname, 'ocr', 'ocr-pdf.ps1');
const cache = new Map();

function ocrPdfText(pdfPath, { timeoutMs = 120000 } = {}) {
  if (process.platform !== 'win32' || !pdfPath) return Promise.resolve(null);
  if (cache.has(pdfPath)) return cache.get(pdfPath);
  const run = new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-PdfPath', pdfPath],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout) => resolve(err || !String(stdout || '').trim() ? null : String(stdout)));
  });
  cache.set(pdfPath, run);
  return run;
}

// OCR reads printed text with small slips ("Room WI 96" for "W196", "Page I" for "Page 1", "FallL"), so compare
// letters/digits only, with look-alike characters folded together, and allow a little difference per word.
const fold = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '')
  .replace(/[0o]/g, 'o').replace(/[1il|]/g, 'l').replace(/5/g, 's').replace(/8/g, 'b').replace(/rn/g, 'm');
function editDistance(a, b) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  }
  return dp[a.length][b.length];
}

// Is `expected` (fixed wording from the mapping doc) on the page according to the OCR text? Fill-in lines ("____"),
// checkbox glyphs and punctuation are ignored. Whole phrase first; else ≥85% of its words (3+ letters) each found
// within one OCR slip. `exact` keeps only the whole-phrase test (letters/digits in order, look-alikes folded) — for
// pages where most wording IS text and OCR only stands in for a few graphic phrases, the 85% rule would also pass a
// real one-word difference (the mapping doc's "ELGIBLE" vs the printed "ELIGIBLE", DIG122A 2026-10-20).
function ocrContains(ocrText, expected, { exact = false } = {}) {
  const want = String(expected || '').replace(/_{2,}/g, ' ');
  // A list number on its own ("2.", "4.", "(a)" — DIG47's question numbers): that token at the start of an OCR line or
  // after a space.
  const num = want.trim().match(/^\(?([0-9]{1,2}|[a-z])[.)]$/i);
  if (num) return new RegExp(`(^|\\s)\\(?${num[1]}[.)]`, 'im').test(String(ocrText || ''));
  const whole = fold(want);
  if (whole.length < 2) return false;
  const hay = fold(ocrText);
  if (hay.includes(whole)) return true;
  if (exact) return false;
  const words = (want.toLowerCase().match(/[a-z0-9]{3,}/g) || []).map(fold);
  if (!words.length) return false;
  const ocrWords = new Set((String(ocrText).toLowerCase().match(/[a-z0-9]{2,}/g) || []).map(fold));
  const hit = (w) => ocrWords.has(w) || hay.includes(w) || [...ocrWords].some((o) => Math.abs(o.length - w.length) <= 1 && editDistance(o, w) <= (w.length >= 6 ? 2 : 1));
  const found = words.filter(hit).length;
  return found / words.length >= 0.85;
}

// EVERY word of the passage is on the page, in order, each within one OCR slip of the printed word, with at most two
// stray tokens between words (a checkbox, a line break artefact). DIG192 11/19: all-caps form questions drawn as graphics
// ("WERE YOU THE DRIVER OF OUR POLICYHOLDER'S CAR?") read with one wrong letter, so the exact test failed although the
// wording is printed. A passage with a word missing or overprinted (DIG122A) still fails this.
function ocrContainsInOrder(ocrText, expected) {
  const want = (String(expected || '').toLowerCase().match(/[a-z0-9]+/g) || []).map(fold).filter((w) => w.length >= 2);
  if (want.length < 2) return false;
  const toks = (String(ocrText || '').toLowerCase().match(/[a-z0-9]+/g) || []).map(fold).filter(Boolean);
  // A 2-3 letter word with its first or last letter lost next to a box/border ("IN OUR" read as "N OUR", DIG190/191/196
  // print run 12/09) still matches; a different short word ("ON" for "IN") doesn't.
  const same = (o, w) => o === w || (w.length <= 3 && o.length === w.length - 1 && o.length > 0 && (w.endsWith(o) || w.startsWith(o))) || (w.length >= 4 &&Math.abs(o.length - w.length) <= 1 && editDistance(o, w) <= (w.length >= 7 ? 2 : 1));
  for (let s = 0; s < toks.length; s++) {
    if (!same(toks[s], want[0])) continue;
    let i = s; let ok = true;
    for (let k = 1; k < want.length && ok; k++) {
      ok = false;
      for (let j = i + 1; j <= Math.min(i + 3, toks.length - 1); j++) if (same(toks[j], want[k])) { i = j; ok = true; break; }
    }
    if (ok) return true;
  }
  return false;
}

// A mapping-doc line that joins side-by-side columns with tabs ("Do you have any othertheft insurance?\t\tYes\t\tNo",
// the Spanish DIG150MIS two-column page): OCR reads each column as its own line, so the joined phrase is never found.
// Passes when every column segment is printed on its own (OCR or text layer; letters/digits in order, look-alikes
// folded, spaces ignored). A real wording difference inside a segment still fails. Ranjith's 2026-11-25 run.
function ocrContainsSegments(ocrText, expected, textLayer = '') {
  const segs = String(expected || '').split(/\t+/).map((s) => s.replace(/_{2,}/g, ' ').trim()).filter((s) => fold(s).length >= 2);
  if (segs.length < 2) return false;
  const hay = fold(ocrText) + '|' + fold(textLayer);
  return segs.every((s) => hay.includes(fold(s)));
}

module.exports = { ocrPdfText, ocrContains, ocrContainsInOrder, ocrContainsSegments };
