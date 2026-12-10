// OCR losing one letter of a short word next to a box border is not a wording difference (print run 12/09, DIG190/191/196).
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ocrContainsInOrder } = require('../../helpers/smartComm/pdfOcrService');

test('"IN OUR" read as "N OUR" still matches; a different or missing word does not', () => {
  const want = 'WERE YOU A PASSENGER IN OUR POLICYHOLDER’S CAR?';
  assert.equal(ocrContainsInOrder("WERE YOU A PASSENGER N OUR POLICYHOLDER'S CAR?", want), true);
  assert.equal(ocrContainsInOrder("WERE YOU A PASSENGER ON OUR POLICYHOLDER'S CAR?", want), false);
  assert.equal(ocrContainsInOrder("WERE YOU THE DRIVER OF POLICYHOLDER'S CAR", "WERE YOU THE DRIVER OF OUR POLICYHOLDER'S CAR?"), false);
});
