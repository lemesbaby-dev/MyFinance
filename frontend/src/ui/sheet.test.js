import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sheetCloses, sheetOffset } from './logic.js';

test('sheetCloses: passa de 30% da altura fecha, peteleco rápido fecha, resto volta', () => {
  assert.equal(sheetCloses(121, 0, 400), true);
  assert.equal(sheetCloses(120, 0, 400), false);
  assert.equal(sheetCloses(80, 0.6, 600), true);
  assert.equal(sheetCloses(79, 2, 600), false);
  assert.equal(sheetCloses(100, 0.3, 600), false);
  assert.equal(sheetCloses(0, 5, 600), false);
});

test('sheetOffset: segue o dedo para baixo, resiste e limita para cima', () => {
  assert.equal(sheetOffset(50), 50);
  assert.equal(sheetOffset(0), 0);
  assert.equal(sheetOffset(-20), -5);
  assert.equal(sheetOffset(-400), -16);
});
