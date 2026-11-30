/**
 * helpers/oneInc/profiles/payeeAccepted.js — claims whose OneInc payment a payee has already accepted / rejected on the
 * payee portal (scripts/oneIncPayeePrep.js builds them; the payee step is done by hand with the texted code). Ledger:
 * <TestData>/payee-prep-test.json. Each profile is ONE claim; the cases on it only read the check (read-only).
 */
'use strict';

const one = (label, claim) => ({ label, lob: 'AUTO', state: 'PA', prefix: /^PA-PA-/, poolOnly: true, seed: [claim] });
module.exports = {
  PAYEE_DD: one('Payee accepted the OneInc payment as Direct Deposit ($1.71, 11/12)', 'PA-PA-01-26-0749339'),
  // QA's updated plan 2026-11-27 (1013 UIF TC-016): claim named by QA, Issued Direct Deposit check (Customer Choice).
  AGG_LIMIT_QA: { label: 'BA claim with an exceeded aggregate limit (1013 VBR TC-090, QA 2026-11-30)', lob: 'CPP', state: 'PA', prefix: /^CPP-PA-/, poolOnly: true, seed: ['CPP-PA-01-26-0749516'] },
  PAYEE_DD_QA: one('QA claim with an Issued Direct Deposit OneInc payment (1013 UIF TC-016 updated plan)', 'PA-PA-01-26-0749434'),
  PAYEE_PAYPAL_VOIDED: one('Payee accepted as PayPal, then voided in ClaimCenter → OneInc Stopped ($1.81, 11/12)', 'PA-PA-01-26-0749343'),
  PAYEE_REJECTED: one('Payee rejected the OneInc payment ($1.86, 11/12)', 'PA-PA-01-26-0749347'),
  PAYEE_MAILED: one('Payee accepted as Physical (mailed) check ($1.85, 11/12)', 'PA-PA-01-26-0749346'),
  PAYEE_EXPEDITE: { ...one('Expedite Mail check issued by OneInc ($1.89; claim from the payee-prep ledger, slot expedite)', null), seedFirst: true },
};
// The first expedite check (PA-PA-01-26-0749349) went out Standard — prep set no Payment Delivery (OneInc: Expedite=N, 2026-11-12);
// the slot is re-prepared, so the claim is read from the ledger each time.
Object.defineProperty(module.exports.PAYEE_EXPEDITE, 'seed', { enumerable: true, get: () => {
  try {
    const l = JSON.parse(require('fs').readFileSync(require('path').join(require('path').dirname(require('../claimPicker').POOL_FILE), `payee-prep-${(process.env.CC_TIER || 'test').toLowerCase()}.json`), 'utf8'));
    return l.filter((e) => e.slot === 'expedite' && e.claim && e.status !== 'failed').map((e) => e.claim).slice(-1);
  } catch (_) { return []; }
} });
