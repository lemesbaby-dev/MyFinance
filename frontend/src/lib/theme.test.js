import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTheme, getCvd, getAccent, setTheme, setCvd, setAccent, applyTheme } from './theme.js';

const store = new Map();
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
const root = { dataset: {}, ownerDocument: { querySelectorAll: () => [] } };

test('tema e daltonismo: gravam, aplicam no <html> e "sistema" remove o atributo', () => {
  assert.equal(getTheme(), 'system');
  setTheme('dark', root); assert.equal(root.dataset.theme, 'dark'); assert.equal(store.get('mf.theme'), 'dark');
  setCvd(true, root); assert.equal(root.dataset.cvd, 'on'); assert.equal(getCvd(), true);
  setTheme('system', root); assert.equal(root.dataset.theme, undefined); assert.equal(store.has('mf.theme'), false);
  setCvd(false, root); assert.equal(root.dataset.cvd, undefined); assert.equal(store.has('mf.cvd'), false);
});

test('destaque: grava, aplica data-accent e damasco (padrão) remove o atributo', () => {
  assert.equal(getAccent(), 'damasco');
  setAccent('indigo', root); assert.equal(root.dataset.accent, 'indigo'); assert.equal(store.get('mf.accent'), 'indigo');
  setAccent('roxo', root); assert.equal(root.dataset.accent, undefined); assert.equal(store.has('mf.accent'), false);
  setAccent('salvia', root); setAccent('damasco', root); assert.equal(root.dataset.accent, undefined); assert.equal(store.has('mf.accent'), false);
  store.set('mf.accent', 'roxo'); assert.equal(getAccent(), 'damasco');
  store.delete('mf.accent');
});

test('<meta theme-color> segue o tema escolhido e volta ao original em "sistema"', () => {
  const metas = [{ content: '#FFF6EC', dataset: {} }, { content: '#17110D', dataset: {} }];
  const r = { dataset: {}, ownerDocument: { querySelectorAll: () => metas } };
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => (r.dataset.theme === 'dark' ? ' #17110D' : ' #FFF6EC') });
  setTheme('dark', r); assert.deepEqual(metas.map((m) => m.content), ['#17110D', '#17110D']);
  setTheme('light', r); assert.deepEqual(metas.map((m) => m.content), ['#FFF6EC', '#FFF6EC']);
  setTheme('system', r); assert.deepEqual(metas.map((m) => m.content), ['#FFF6EC', '#17110D']);
});

test('valor inválido ou storage quebrado cai no padrão', () => {
  store.set('mf.theme', 'roxo');
  assert.equal(getTheme(), 'system');
  globalThis.localStorage = { getItem() { throw new Error('x'); }, setItem() { throw new Error('x'); }, removeItem() { throw new Error('x'); } };
  assert.doesNotThrow(() => { setTheme('light', root); applyTheme(root); });
  assert.equal(getCvd(), false);
  assert.equal(getAccent(), 'damasco');
});
