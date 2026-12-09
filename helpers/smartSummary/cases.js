/**
 * Smart Summarization (CC Cloud FE, UC-4) case catalog: one place for the Jira story mapping, the test-case workbook rows
 * and the runner. kind:
 *   notes   - Overview tab / claim-notes summary (run by the hand-written blocks in scripts/runSmartSummary.js)
 *   doc     - select documents on the Summarizer Documents tab whose row matches `match`, Summarize, read Document Summary;
 *             `expect` = keywords the summary should contain (FAIL when none found), `sizeMb`/`pages` informational
 *   sla     - timing cases built from the timings every run records (SS_SLA_<ID> env = threshold in seconds, else REVIEW)
 *   bulk    - large claim-notes cases (claim seeded with ~110 notes by the runner)
 *   manual  - business sign-off; the runner only produces the evidence (SLA sheet)
 *   blocked - needs something the harness cannot get unattended
 * Document test data: name each ImageRight document with its case id prefix (e.g. "SS-031 PA AA-600 crash report.pdf") so the
 * runner can find it; the `match` regex is the fallback when the file is not named that way.
 */
const S = {
  1092: 'GCCM-1092', 1094: 'GCCM-1094', 1095: 'GCCM-1095', 1096: 'GCCM-1096', 1097: 'GCCM-1097', 1099: 'GCCM-1099',
  1100: 'GCCM-1100', 1101: 'GCCM-1101', 1105: 'GCCM-1105', 1106: 'GCCM-1106', 1108: 'GCCM-1108',
};
const STORY_TITLES = {
  'GCCM-1092': 'Regression - Different extensions of documents',
  'GCCM-1094': 'Regression - Different sizes of documents',
  'GCCM-1095': 'Regression - Different formats and variations of Police Reports',
  'GCCM-1096': 'Regression - Different formats for Vehicle damage reports or repair estimates',
  'GCCM-1097': 'Regression - Different formats for Medical Reports',
  'GCCM-1099': 'QA - SLA Definition based on regression testing',
  'GCCM-1100': 'UAT - Document Summarization',
  'GCCM-1101': 'SLA agreement with business for document summarization',
  'GCCM-1105': 'QA - Larger claim notes',
  'GCCM-1106': 'UAT - Claim notes summarization',
  'GCCM-1108': 'Coverage Verification - UAT',
};

const doc = (id, story, title, match, expect, data, extra = {}) => ({ id, story, title, kind: 'doc', match, expect, data, ...extra });

const CASES = [
  // ── GCCM-1106 UAT - Claim notes summarization ────────────────────────────────────────────────────────────────────
  { id: 'FE-SS-004', story: S[1106], kind: 'notes', title: 'Top Sheet / Claim Summary generated', data: 'CA claim with FNOL description' },
  { id: 'FE-SS-005', story: S[1106], kind: 'notes', title: 'Fact accuracy vs the claim file', data: 'Same claim; Loss Details as source of truth' },
  { id: 'FE-SS-006', story: S[1106], kind: 'blocked', title: 'Multi-vehicle / fleet claim', data: 'CA claim with 2+ vehicle incidents (policy with listed drivers)' },
  { id: 'FE-SS-007', story: S[1106], kind: 'notes', title: 'Regenerate only when claim data changes', data: 'Claim; a new note is added by the run' },
  { id: 'FE-SS-014', story: S[1106], kind: 'blocked', title: 'Permission-controlled access', data: 'SSO identity per role' },
  { id: 'FE-SS-016', story: S[1106], kind: 'notes', title: 'Inconsistent accounts are kept apart', data: 'Two conflicting statement notes, added by the run' },
  { id: 'FE-SS-018', story: S[1106], kind: 'notes', title: 'Claim with no docs or notes', data: 'Fresh claim, no notes' },

  // ── GCCM-1100 UAT - Document Summarization ──────────────────────────────────────────────────────────────────────
  doc('FE-SS-001', S[1100], 'Classify + extract: Police Report (text PDF)', /police|crash|accident report/i, ['police', 'report'], 'Police report, searchable PDF'),
  doc('FE-SS-002', S[1100], 'Extract content from scanned PDF / photo (OCR)', /scan|photo|jpe?g|png|image/i, [], 'Scanned (non-searchable) PDF and a JPG/PNG'),
  doc('FE-SS-003', S[1100], 'Unsupported files are skipped (video, zip)', /mp4|mov|avi|zip|video/i, [], 'MP4 and ZIP', { expectSkip: true }),
  doc('FE-SS-008', S[1100], 'Police Report summary', /police|crash/i, ['vehicle', 'driver'], 'Police report'),
  doc('FE-SS-009', S[1100], 'Vehicle Damage / appraisal summary', /apprais|estimate|damage/i, ['estimate', 'damage', 'total'], 'Appraisal / repair estimate'),
  doc('FE-SS-010', S[1100], 'Medical Report summary', /medical|treatment|hospital|physician/i, ['diagnos', 'treatment'], 'Medical record'),
  doc('FE-SS-011', S[1100], 'Attorney / litigation docs not summarized', /attorney|letter of rep|summons|complaint|suit/i, [], 'Letter of representation', { expectSkip: true }),
  doc('FE-SS-012', S[1100], 'Document revision creates a new version', /./, [], 'Any document with 2 versions in ImageRight'),
  doc('FE-SS-013', S[1100], 'Document deletion', /./, [], 'Any document removed in ImageRight after summarizing'),
  doc('FE-SS-015', S[1100], 'Statements link to the source doc/version', /./, [], 'Any summarized document', { needLinks: true }),

  // ── GCCM-1092 Different extensions ──────────────────────────────────────────────────────────────────────────────
  doc('FE-SS-019', S[1092], 'Extension: PDF (searchable text)', /\.pdf\b/i, [], 'Text PDF'),
  doc('FE-SS-020', S[1092], 'Extension: PDF scanned image (no text layer)', /scan.*\.pdf|\.pdf.*scan/i, [], 'Scanned PDF'),
  doc('FE-SS-021', S[1092], 'Extension: Word DOCX / DOC', /\.docx?\b/i, [], 'DOCX and DOC'),
  doc('FE-SS-022', S[1092], 'Extension: Image JPG / JPEG / PNG', /\.(jpe?g|png)\b/i, [], 'Photo of a document'),
  doc('FE-SS-023', S[1092], 'Extension: TIFF / TIF (multi-page)', /\.tiff?\b/i, [], 'Multi-page TIFF (typical scanner/fax output)'),
  doc('FE-SS-024', S[1092], 'Extension: Email MSG / EML with body text', /\.(msg|eml)\b/i, [], 'Outlook MSG and EML'),
  doc('FE-SS-025', S[1092], 'Extension: TXT / RTF', /\.(txt|rtf)\b/i, [], 'Plain text and RTF'),
  doc('FE-SS-026', S[1092], 'Extension: Excel XLSX / CSV', /\.(xlsx?|csv)\b/i, [], 'Spreadsheet estimate / ledger'),
  doc('FE-SS-027', S[1092], 'Extension: HEIC / BMP / GIF images', /\.(heic|bmp|gif)\b/i, [], 'Phone photo (HEIC) and BMP'),
  doc('FE-SS-028', S[1092], 'Unsupported extension handled gracefully (EXE, password-protected PDF)', /\.exe\b|password|protected|encrypt/i, [], 'Password-protected PDF', { expectSkip: true }),

  // ── GCCM-1094 Different sizes ───────────────────────────────────────────────────────────────────────────────────
  doc('FE-SS-029', S[1094], 'Size: 1-page document (< 200 KB)', /size.?small|1.?page/i, [], 'One-page PDF', { sizeMb: 0.2, pages: 1 }),
  doc('FE-SS-030', S[1094], 'Size: medium document (10-30 pages, ~5 MB)', /size.?medium/i, [], '10-30 page PDF', { sizeMb: 5, pages: 20 }),
  doc('FE-SS-031', S[1094], 'Size: large document (100+ pages, 25+ MB)', /size.?large|100.?page/i, [], '100+ page medical / litigation file', { sizeMb: 25, pages: 100 }),
  doc('FE-SS-032', S[1094], 'Size: at / over the ImageRight max upload size', /size.?max|oversize/i, [], 'File at the size limit', { sizeMb: 50 }),
  doc('FE-SS-033', S[1094], 'Size: many documents summarized together (10 selected)', /./, [], '10 documents selected at once', { multi: 10 }),

  // ── GCCM-1095 Police report formats ─────────────────────────────────────────────────────────────────────────────
  doc('FE-SS-034', S[1095], 'Police: state crash report form (e.g. PA AA-600, MD ACRS, IN ARIES)', /aa.?600|acrs|aries|crash report/i, ['crash', 'vehicle'], 'State crash report form'),
  doc('FE-SS-035', S[1095], 'Police: multi-vehicle report (3+ units)', /multi.?vehicle|3.?vehicle|units/i, ['vehicle'], 'Report with 3+ units'),
  doc('FE-SS-036', S[1095], 'Police: handwritten / scanned officer report', /handwrit|scan.*police|police.*scan/i, ['officer'], 'Handwritten scan'),
  doc('FE-SS-037', S[1095], 'Police: report with diagram and narrative', /diagram|narrative/i, ['narrative'], 'Report with collision diagram'),
  doc('FE-SS-038', S[1095], 'Police: supplemental / amended report', /supplement.*police|amended|police.*supplement/i, ['supplement'], 'Supplemental report'),
  doc('FE-SS-039', S[1095], 'Police: citation / ticket issued', /citation|ticket/i, ['citation'], 'Report listing a citation'),
  doc('FE-SS-040', S[1095], 'Police: report with injuries and EMS transport', /ems|ambulance|injur.*police/i, ['injur'], 'Report with injured parties'),

  // ── GCCM-1096 Vehicle damage / repair estimate formats ──────────────────────────────────────────────────────────
  doc('FE-SS-041', S[1096], 'Estimate: CCC ONE format', /ccc/i, ['estimate', 'total'], 'CCC ONE estimate'),
  doc('FE-SS-042', S[1096], 'Estimate: Mitchell format', /mitchell/i, ['estimate', 'total'], 'Mitchell estimate'),
  doc('FE-SS-043', S[1096], 'Estimate: Audatex / Solera format', /audatex|solera/i, ['estimate', 'total'], 'Audatex estimate'),
  doc('FE-SS-044', S[1096], 'Estimate: supplement to an earlier estimate', /supplement/i, ['supplement'], 'Supplement S01'),
  doc('FE-SS-045', S[1096], 'Total loss valuation report', /total.?loss|valuation/i, ['total loss', 'value'], 'Total loss valuation'),
  doc('FE-SS-046', S[1096], 'Body shop invoice / final repair bill', /invoice|repair bill/i, ['invoice', 'total'], 'Shop invoice'),
  doc('FE-SS-047', S[1096], 'Photo-only damage report (no estimate text)', /damage.?photo|photos/i, [], 'Damage photos'),
  doc('FE-SS-048', S[1096], 'Heavy truck / commercial unit estimate', /truck|tractor|trailer/i, ['truck'], 'Box truck / trailer estimate'),

  // ── GCCM-1097 Medical report formats ────────────────────────────────────────────────────────────────────────────
  doc('FE-SS-049', S[1097], 'Medical: ER / hospital record', /\ber\b|emergency|hospital/i, ['diagnos'], 'ER discharge'),
  doc('FE-SS-050', S[1097], 'Medical: bill CMS-1500 / UB-04', /1500|ub.?04|medical bill/i, ['charge'], 'CMS-1500 and UB-04'),
  doc('FE-SS-051', S[1097], 'Medical: physician narrative / IME', /ime|narrative|physician/i, ['diagnos'], 'IME report'),
  doc('FE-SS-052', S[1097], 'Medical: PT / chiropractic visit notes', /\bpt\b|physical therapy|chiro/i, ['therapy'], 'PT notes, several visits'),
  doc('FE-SS-053', S[1097], 'Medical: imaging report (X-ray / MRI)', /mri|x.?ray|radiolog|imaging/i, ['impression'], 'MRI report'),
  doc('FE-SS-054', S[1097], 'Medical: handwritten / scanned clinic notes', /handwrit|scan.*medical|medical.*scan/i, [], 'Handwritten clinic notes'),
  doc('FE-SS-055', S[1097], 'Medical: pharmacy / prescription records', /pharm|rx|prescription/i, ['medication'], 'Pharmacy ledger'),

  // ── GCCM-1105 QA - Larger claim notes ───────────────────────────────────────────────────────────────────────────
  { id: 'FE-SS-017', story: S[1105], kind: 'blocked', title: 'Large commercial auto file (100+ documents)', data: 'Claim with 100+ ImageRight documents' },
  { id: 'FE-SS-056', story: S[1105], kind: 'bulk', title: 'Claim with 100+ notes: summary is generated', data: 'Claim seeded with ~110 notes by the run' },
  { id: 'FE-SS-057', story: S[1105], kind: 'bulk', title: 'Claim with 100+ notes: early, middle and late facts are all kept', data: 'Planted facts in note 3, 55 and 108' },
  { id: 'FE-SS-058', story: S[1105], kind: 'bulk', title: 'Claim with 100+ notes: regenerate time', data: 'Same claim, one more note added' },

  // ── GCCM-1099 QA - SLA definition (timings from every run) ──────────────────────────────────────────────────────
  { id: 'FE-SS-059', story: S[1099], kind: 'sla', title: 'SLA: Smart Claim Overview load time', metric: 'overviewLoad' },
  { id: 'FE-SS-060', story: S[1099], kind: 'sla', title: 'SLA: claim-notes summary regenerate time', metric: 'regenerate' },
  { id: 'FE-SS-061', story: S[1099], kind: 'sla', title: 'SLA: single document summarize time (by size)', metric: 'docSummarize' },
  { id: 'FE-SS-062', story: S[1099], kind: 'sla', title: 'SLA: multi-document summarize time', metric: 'docSummarizeMulti' },
  { id: 'FE-SS-063', story: S[1099], kind: 'sla', title: 'SLA: Coverage Analysis time', metric: 'coverage' },
  { id: 'FE-SS-064', story: S[1099], kind: 'sla', title: 'SLA: large-claim (100+ notes) regenerate time', metric: 'regenerateLarge' },

  // ── GCCM-1101 SLA agreement with business ───────────────────────────────────────────────────────────────────────
  { id: 'FE-SS-065', story: S[1101], kind: 'manual', title: 'SLA thresholds agreed and signed off by business', data: 'SLA sheet from FE-SS-059..064 runs' },

  // ── GCCM-1108 Coverage Verification - UAT ───────────────────────────────────────────────────────────────────────
  { id: 'COV', story: S[1108], kind: 'notes', title: 'Coverage Analysis tab renders a verdict per exposure', data: 'CA claim with exposures' },
  { id: 'FE-SS-066', story: S[1108], kind: 'cov', title: 'Coverage Analysis on a claim with no exposures shows "nothing to analyze"', data: 'CA claim with no exposures (--covnone)' },
  { id: 'FE-SS-067', story: S[1108], kind: 'cov', title: 'One coverage verdict per exposure on a multi-exposure claim', data: 'CA claim with 2+ exposures (--covmulti)' },
  { id: 'FE-SS-068', story: S[1108], kind: 'cov', title: 'Each verdict names the exposure coverage shown in ClaimCenter', data: 'CA claim with exposures' },
  { id: 'FE-SS-069', story: S[1108], kind: 'cov', title: 'Verdict is consistent with the policy (covered vs excluded/denied)', data: 'CA claim with exposures; reviewer confirms against the policy' },
  { id: 'FE-SS-070', story: S[1108], kind: 'cov', title: 'Report draws on claim documents (police report, estimate, medical report)', data: 'CA claim with ImageRight PR/EST/APPR/MEDR documents (--covdocs)' },
  { id: 'FE-SS-071', story: S[1108], kind: 'cov', title: '"Save as note" writes the report to the claim notes', data: 'CA claim with exposures' },
  { id: 'FE-SS-072', story: S[1108], kind: 'cov', title: '"Collapse all" / expand controls work', data: 'CA claim with exposures' },
  { id: 'FE-SS-073', story: S[1108], kind: 'cov', title: 'AI-mistakes disclaimer is shown on the report', data: 'any claim' },
  { id: 'FE-SS-074', story: S[1108], kind: 'cov', title: 'Re-opening the tab gives a consistent verdict', data: 'CA claim with exposures' },
  { id: 'FE-SS-075', story: S[1108], kind: 'blocked', title: 'Coverage Analysis on Property / HO / WC claims', data: 'Out of the current CA-only scope' },
  { id: 'FE-SS-076', story: S[1108], kind: 'blocked', title: 'User without access does not see the Coverage Analysis tab', data: 'Needs a second SSO identity (see FE-SS-014)' },
];

module.exports = { CASES, STORY_TITLES };
