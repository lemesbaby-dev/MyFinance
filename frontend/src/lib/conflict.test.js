// node --test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diffs, closing, beyond } from './conflict.js';

const nbsp = (s) => s.replace(/ /g, ' ');
const names = (kind, id) => ({ 'account/a1': 'Nubank', 'account/a2': 'Carteira', 'category/c1': 'Moradia' })[`${kind}/${id}`];
const show = (mine, cur) => diffs(mine, cur, names).map((d) => (d.mine === undefined ? d.label : nbsp(`${d.label}: ${d.mine} | ${d.theirs}`)));

test('diffs: lançamento, com dinheiro, data, situação e nomes de conta e categoria', () => {
  const cur = { description: 'Mercado', amount_cents: 1000, date: '2026-11-05', status: 'paid', notes: 'de lá', account_id: 'a1', category_id: 'c1', recurrence_id: null };
  const mine = { description: 'Mercado', amount_cents: 2050, date: '2026-12-01', status: 'pending', notes: '', account_id: 'a2', category_id: null, recurrence_id: null };
  assert.deepEqual(show(mine, cur), [
    'valor: R$ 20,50 | R$ 10,00',
    'data: 01/12/2026 | 05/11/2026',
    'situação: pendente | efetivado',
    'notas: vazio | "de lá"',
    'conta: Carteira | Nubank',
    'categoria: nenhuma | Moradia',
  ]);
  assert.deepEqual(show(cur, cur), []);
  assert.deepEqual(diffs(undefined, cur), [], 'exclusão não tem versão para comparar');
  assert.deepEqual(diffs(mine, undefined), []);
});

test('diffs: conta ou categoria que não existe mais, e ausente igual a null', () => {
  assert.deepEqual(show({ account_id: 'sumiu', category_id: null }, { account_id: 'a1' }), ['conta: que não existe mais | Nubank']);
});

test('diffs: lançamento que passou para outra repetição vira uma linha sem valores', () => {
  assert.deepEqual(show({ amount_cents: 1, recurrence_id: 'r2' }, { amount_cents: 1, recurrence_id: 'r1' }), ['a sua versão liga este lançamento a outra repetição']);
});

test('diffs: repetição, com ritmo numa linha só, data final e ativa/encerrada', () => {
  const cur = { description: 'Aluguel', amount_cents: 100000, frequency: 'monthly', interval_n: 1, start_date: '2026-08-05', end_date: null, active: true };
  const mine = { ...cur, frequency: 'weekly', interval_n: 2, end_date: '2027-03-04', active: false };
  assert.deepEqual(show(mine, cur), [
    'data final: 04/03/2027 | sem data final',
    'repetição: encerrada | ativa',
    'ritmo: A cada 2 semanas, às quartas | Todo mês, dia 5',
  ]);
});

test('diffs: conta e categoria (tipo, saldo inicial, arquivada)', () => {
  assert.deepEqual(show({ name: 'Nu', type: 'savings', initial_balance_cents: 0, archived: true }, { name: 'Nubank', type: 'checking', initial_balance_cents: 150, archived: false }),
    ['nome: "Nu" | "Nubank"', 'saldo inicial: R$ 0,00 | R$ 1,50', 'tipo de conta: poupança | conta corrente', 'arquivada: sim | não']);
  assert.deepEqual(show({ kind: 'income', parent_id: 'c1' }, { kind: 'expense', parent_id: null }), ['categoria-mãe: Moradia | nenhuma', 'tipo: receita | despesa']);
});

test('closing: só o encerramento daqui entra na versão de lá', () => {
  const cur = { description: 'de lá', start_date: '2026-08-05', end_date: null, active: true };
  assert.deepEqual(closing({ description: 'daqui', end_date: '2027-03-04', active: true }, cur), { ...cur, end_date: '2027-03-04' });
  assert.deepEqual(closing({ end_date: '2026-11-26', active: false }, cur), { ...cur, end_date: '2026-11-26', active: false });
  assert.deepEqual(closing({ end_date: null, active: false }, cur), { ...cur, active: false });
  assert.equal(closing({ description: 'daqui', end_date: null, active: true }, cur), null, 'a daqui não encerra nada');
  assert.equal(closing({ end_date: '2027-06-01', active: true }, { ...cur, end_date: '2027-03-04' }), null, 'a de lá já termina antes');
  assert.deepEqual(closing({ end_date: '2027-01-01', active: true }, { ...cur, end_date: '2027-03-04' }), { ...cur, end_date: '2027-01-01' });
  assert.equal(closing({ end_date: null, active: false }, { ...cur, active: false }), null);
  // a de lá mudou o início para depois do fim daqui: data final antes do início seria recusada, então desativa
  assert.deepEqual(closing({ end_date: '2026-09-01', active: true }, { ...cur, start_date: '2026-10-05' }), { ...cur, start_date: '2026-10-05', active: false });
});

test('beyond: pendente depois da data final; sem data final, só se a repetição está desativada', () => {
  const t = (date, status = 'pending') => ({ date, status });
  assert.equal(beyond({ end_date: '2027-03-04', active: true }, t('2027-03-05')), true);
  assert.equal(beyond({ end_date: '2027-03-04', active: true }, t('2027-03-04')), false);
  assert.equal(beyond({ end_date: '2027-03-04', active: false }, t('2027-03-01')), false, 'atrasada de repetição encerrada fica');
  assert.equal(beyond({ end_date: null, active: false }, t('2020-01-01')), true);
  assert.equal(beyond({ end_date: null, active: true }, t('2030-01-01')), false);
  assert.equal(beyond({ end_date: null, active: false }, t('2030-01-01', 'paid')), false, 'efetivado nunca');
});
