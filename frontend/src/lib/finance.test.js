// Vetores portados de backend/internal/finance/finance_test.go (que deixou de existir) + saldos e visão do mês.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { money, parseMoney } from './format.js';
import {
  addMonths, addDays, occurrences, splitInstallments, balances, monthView, materialize, horizon, shiftMonth, monthEnd,
  validateRule, parseISO, txDoc, isValidISO, validCents, adjustment, filterTxs, rhythm, recurrenceView, nextOccurrence, restartDate,
  recentDescriptions, lastByDescription, lastChoice, balanceSeries,
} from './finance.js';

const nbsp = (s) => s.replace(/ /g, ' ');

test('money: formata BRL', () => {
  const cases = { 0: 'R$ 0,00', 5: 'R$ 0,05', 123456: 'R$ 1.234,56', 100000000: 'R$ 1.000.000,00', [-2550]: '-R$ 25,50' };
  for (const [c, want] of Object.entries(cases)) assert.equal(nbsp(money(+c)), want);
});

test('parseMoney: aceita formatos brasileiros e rejeita lixo', () => {
  const cases = { '1.234,56': 123456, '1234,56': 123456, '1234.56': 123456, 'R$ 12,5': 1250, 12: 1200, '0,99': 99, '-10,00': -1000, '1.000': 100000 };
  for (const [s, want] of Object.entries(cases)) assert.equal(parseMoney(s), want, s);
  for (const bad of ['', 'abc', 'R$', '0,001', '1.23.4', '1,000', '-']) assert.equal(parseMoney(bad), null, bad);
});

test('datas: validação e aritmética', () => {
  for (const bad of ['2026-02-30', '2026-13-01', '01/10/2026', '', null]) assert.throws(() => parseISO(bad), bad);
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2026-03-01', -1), '2026-02-28');
  assert.equal(addMonths('2026-01-31', 1), '2026-02-28');
  assert.equal(addMonths('2026-11-30', 3), '2027-02-28');
  assert.equal(addMonths('2026-01-15', -2), '2025-11-15');
  assert.equal(monthEnd('2028-02'), '2028-02-29');
  assert.equal(shiftMonth('2026-12', 1), '2027-01');
  assert.equal(shiftMonth('2026-01', -1), '2025-12');
});

const rule = (o) => ({ frequency: 'monthly', interval_n: 1, start_date: '2026-01-31', end_date: null, ...o });

test('mensal: dia 31 encolhe em mês curto e volta (31/01 → 28/02 → 31/03)', () => {
  assert.deepEqual(occurrences(rule({}), '2026-01-01', '2026-05-31'),
    ['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30', '2026-05-31']);
});

test('mensal: ano bissexto', () => {
  assert.deepEqual(occurrences(rule({ start_date: '2028-01-31' }), '2028-02-01', '2028-02-29'), ['2028-02-29']);
});

test('intervalo e data final', () => {
  assert.deepEqual(occurrences(rule({ interval_n: 3, start_date: '2026-01-15', end_date: '2026-12-01' }), '2026-01-01', '2030-01-01'),
    ['2026-01-15', '2026-04-15', '2026-07-15', '2026-10-15']);
});

test('janela começa depois do início da regra', () => {
  assert.deepEqual(occurrences(rule({ frequency: 'weekly', interval_n: 2, start_date: '2026-01-01' }), '2026-01-20', '2026-02-20'),
    ['2026-01-29', '2026-02-12']);
});

test('anual: 29/02', () => {
  assert.deepEqual(occurrences(rule({ frequency: 'yearly', start_date: '2028-02-29' }), '2028-01-01', '2030-12-31'),
    ['2028-02-29', '2029-02-28', '2030-02-28']);
});

test('regra inválida é recusada', () => {
  for (const bad of [{ frequency: 'x' }, { interval_n: 0 }, { interval_n: 1001 }, { interval_n: 1.5 }, { end_date: '2025-01-01' }, { start_date: '2026-02-30' }]) {
    assert.throws(() => validateRule(rule(bad)), JSON.stringify(bad));
  }
});

test('parcelas: soma = total, sobra nas primeiras, mês curto', () => {
  const ps = splitInstallments(10000, 3, '2026-01-31');
  assert.deepEqual(ps.map((p) => p.amount_cents), [3334, 3333, 3333]);
  assert.deepEqual(ps.map((p) => p.date), ['2026-01-31', '2026-02-28', '2026-03-31']);
  assert.deepEqual(ps.map((p) => p.no), [1, 2, 3]);
  assert.equal(ps.reduce((s, p) => s + p.amount_cents, 0), 10000);
  assert.throws(() => splitInstallments(0, 3, '2026-01-01'));
  assert.throws(() => splitInstallments(100, 0, '2026-01-01'));
  assert.throws(() => splitInstallments(100, 121, '2026-01-01'));
  for (const n of [1, 7, 60, 120]) assert.equal(splitInstallments(99999, n, '2026-01-01').reduce((s, p) => s + p.amount_cents, 0), 99999);
});

// ---- saldos (mesmos números do antigo TestSaldosAtualEPrevisto do Go) ----
const accounts = [
  { id: 'nu', name: 'Nubank', type: 'checking', initial_balance_cents: 100000, archived: false },
  { id: 'ca', name: 'Carteira', type: 'cash', initial_balance_cents: 5000, archived: false },
];
const tx = (o) => txDoc({ account_id: 'nu', description: 'x', ...o });
const txs = [
  tx({ id: 1, kind: 'income', amount_cents: 500000, date: '2026-10-05', status: 'paid', paid_at: '2026-10-05' }),
  tx({ id: 2, kind: 'expense', amount_cents: 150000, date: '2026-10-10', status: 'paid', paid_at: '2026-10-10' }),
  tx({ id: 3, kind: 'transfer', amount_cents: 20000, date: '2026-10-12', status: 'paid', paid_at: '2026-10-12', transfer_account_id: 'ca' }),
  tx({ id: 4, kind: 'expense', amount_cents: 30000, date: '2026-10-20' }),
  tx({ id: 5, kind: 'expense', amount_cents: 12000, date: '2026-10-30' }),
  tx({ id: 6, kind: 'income', amount_cents: 80000, date: '2026-11-10' }),
];

test('saldo atual e previsto, por conta e total', () => {
  const b = balances(accounts, txs, '2026-10-31');
  assert.equal(b.current_cents, 455000);
  assert.equal(b.projected_cents, 413000);
  const by = Object.fromEntries(b.accounts.map((a) => [a.id, a]));
  assert.deepEqual([by.nu.current_cents, by.nu.projected_cents], [430000, 388000]);
  assert.deepEqual([by.ca.current_cents, by.ca.projected_cents], [25000, 25000]);
  assert.equal(balances(accounts, txs, '2026-11-30').projected_cents, 493000);
});

test('pagar muda o atual, não o previsto; atrasado entra no previsto', () => {
  const t = [tx({ kind: 'expense', amount_cents: 4000, date: '2026-10-15' })];
  const a = [{ ...accounts[0], initial_balance_cents: 10000 }];
  let b = balances(a, t, '2026-10-31');
  assert.deepEqual([b.current_cents, b.projected_cents], [10000, 6000]);
  b = balances(a, [{ ...t[0], status: 'paid', paid_at: '2026-10-15' }], '2026-10-31');
  assert.deepEqual([b.current_cents, b.projected_cents], [6000, 6000]);
  b = balances(a, [tx({ kind: 'expense', amount_cents: 500, date: '2020-01-01' })], '2026-10-31'); // atrasado
  assert.equal(b.projected_cents, 9500);
});

test('conta arquivada fica fora dos saldos', () => {
  const b = balances([{ ...accounts[0], archived: true }, accounts[1]], txs, '2026-10-31');
  assert.deepEqual(b.accounts.map((a) => a.id), ['ca']);
});

test('arquivada: transferência para ela não perde o crédito; totais só com as ativas; `all` mostra o real', () => {
  const accs = [{ id: 'a', name: 'A', type: 'checking', initial_balance_cents: 1000, archived: false },
    { id: 'z', name: 'Z', type: 'checking', initial_balance_cents: 500, archived: true }];
  const t = [tx({ id: 1, kind: 'transfer', amount_cents: 300, account_id: 'a', transfer_account_id: 'z', status: 'paid', date: '2026-10-10' })];
  const b = balances(accs, t, '2026-10-31');
  assert.deepEqual(b.accounts.map((a) => a.id), ['a']);
  assert.equal(b.current_cents, 700);
  const z = b.all.find((a) => a.id === 'z');
  assert.deepEqual([z.archived, z.current_cents], [true, 800]);
});

// ---- visão do mês: Todos / Pendentes / Efetivados ----
const month = '2026-10';
const today = '2026-10-15';
const mtx = [...txs, tx({ id: 7, kind: 'expense', amount_cents: 777, date: '2026-09-25', category_id: 'c1' }), // atrasado de setembro
  tx({ id: 8, kind: 'expense', amount_cents: 2500, date: '2026-10-25', category_id: 'c1' })];

test('filtro Todos soma pagos e pendentes; transferência fica fora dos totais', () => {
  const v = monthView(mtx, month, 'all', today);
  assert.equal(v.rows.length, 6); // ids 1-5 e 8 (o 6 é de novembro e o 7, de setembro)
  assert.equal(v.income_cents, 500000);
  assert.equal(v.expense_cents, 150000 + 30000 + 12000 + 2500);
  assert.equal(v.result_cents, v.income_cents - v.expense_cents);
  assert.ok(v.rows.some((r) => r.kind === 'transfer'), 'transferência aparece na lista');
});

// ---- busca e filtros da aba Mês ----
const ftx = [
  { id: 'f1', kind: 'expense', description: 'Pão de Açúcar', notes: '', account_id: 'a', transfer_account_id: null, category_id: 'sub' },
  { id: 'f2', kind: 'expense', description: 'Farmácia', notes: 'remédio da MÃE', account_id: 'b', transfer_account_id: null, category_id: 'pai' },
  { id: 'f3', kind: 'transfer', description: 'Reserva', notes: '', account_id: 'a', transfer_account_id: 'b', category_id: null },
  { id: 'f4', kind: 'income', description: 'Salário', account_id: 'c', transfer_account_id: null, category_id: 'outra' },
];
const fcats = [{ id: 'pai', parent_id: null }, { id: 'sub', parent_id: 'pai' }, { id: 'outra', parent_id: null }];
const fids = (f) => filterTxs(ftx, f, fcats).map((t) => t.id);

test('filterTxs: sem filtro devolve a própria lista', () => {
  assert.equal(filterTxs(ftx, {}, fcats), ftx);
  assert.equal(filterTxs(ftx, { q: '   ' }, fcats), ftx);
});

test('filterTxs: busca ignora maiúsculas e acentos, em descrição e notas', () => {
  assert.deepEqual(fids({ q: 'pao de acucar' }), ['f1']);
  assert.deepEqual(fids({ q: 'AÇÚCAR' }), ['f1']);
  assert.deepEqual(fids({ q: 'mae' }), ['f2']);
  assert.deepEqual(fids({ q: ' salario ' }), ['f4']); // lançamento sem `notes` não quebra
  assert.deepEqual(fids({ q: 'xyz' }), []);
});

test('filterTxs: conta inclui transferência que sai ou entra nela', () => {
  assert.deepEqual(fids({ accountId: 'a' }), ['f1', 'f3']);
  assert.deepEqual(fids({ accountId: 'b' }), ['f2', 'f3']);
  assert.deepEqual(fids({ accountId: 'c' }), ['f4']);
});

test('filterTxs: categoria pai inclui subcategorias; subcategoria não puxa o pai', () => {
  assert.deepEqual(fids({ categoryId: 'pai' }), ['f1', 'f2']);
  assert.deepEqual(fids({ categoryId: 'sub' }), ['f1']);
});

test('filterTxs: filtros combinam (E) e alimentam o monthView', () => {
  assert.deepEqual(fids({ accountId: 'a', categoryId: 'pai' }), ['f1']);
  assert.deepEqual(fids({ q: 'reserva', accountId: 'b' }), ['f3']);
  assert.deepEqual(fids({ q: 'farm', accountId: 'a' }), []);
  const v = monthView(filterTxs(mtx, { categoryId: 'c1' }), month, 'all', today);
  assert.ok(v.rows.length > 0 && v.rows.every((r) => r.category_id === 'c1'));
  assert.ok(v.spending.every((s) => s.category_id === 'c1'));
  assert.equal(v.income_cents, 0);
});

test('monthView ignora lançamentos de conta arquivada', () => {
  const v = monthView(mtx, month, 'all', today, new Set(['ca']));
  assert.ok(v.rows.length > 0 && v.rows.every((r) => r.account_id !== 'ca'));
  assert.equal(monthView(mtx, month, 'all', today).rows.length, 6);
});

test('filtro Pendentes e Efetivados separam lista, totais e categorias', () => {
  const p = monthView(mtx, month, 'pending', today);
  assert.deepEqual(p.rows.map((r) => r.id), [4, 8, 5]);
  assert.equal(p.expense_cents, 30000 + 2500 + 12000);
  assert.equal(p.income_cents, 0);
  const f = monthView(mtx, month, 'paid', today);
  assert.deepEqual(f.rows.map((r) => r.id), [1, 2, 3]);
  assert.equal(f.income_cents, 500000);
  assert.equal(f.expense_cents, 150000);
  assert.deepEqual(f.spending, [{ category_id: null, cents: 150000 }]);
  assert.deepEqual(p.spending[0], { category_id: null, cents: 42000 });
  assert.deepEqual(p.spending[1], { category_id: 'c1', cents: 2500 });
});

test('atrasados de meses anteriores: aparecem em Todos/Pendentes no mês atual e futuros, nunca em Efetivados', () => {
  assert.deepEqual(monthView(mtx, month, 'all', today).overdue.map((r) => r.id), [7]);
  assert.deepEqual(monthView(mtx, month, 'pending', today).overdue.map((r) => r.id), [7]);
  assert.deepEqual(monthView(mtx, month, 'paid', today).overdue, []);
  assert.deepEqual(monthView(mtx, '2026-09', 'all', today).overdue, [], 'mês passado: o atrasado é da própria lista');
  assert.deepEqual(monthView(mtx, '2026-09', 'pending', today).rows.map((r) => r.id), [7]);
});

// ---- materialização de recorrências ----
let seq = 0;
const newId = () => 'id' + ++seq;
const rec = { id: 'r1', kind: 'expense', description: 'Academia', amount_cents: 9900, account_id: 'nu', category_id: null,
  frequency: 'monthly', interval_n: 1, start_date: '2026-10-01', end_date: null, active: true, generated_until: null };

test('horizonte: hoje + 12 meses, sem estourar no dia 31', () => {
  assert.equal(horizon('2026-10-15'), '2027-10-15');
  assert.equal(horizon('2026-08-31', 6), '2027-02-28');
});

test('materializar: 13 ocorrências, idempotente, janela rola', () => {
  const h = horizon('2026-10-15'); // 2027-10-15
  const m1 = materialize(rec, h, newId);
  assert.equal(m1.txs.length, 13); // out/26 ... out/27
  assert.equal(m1.txs[0].data.recurrence_id, 'r1');
  assert.equal(m1.txs[0].data.status, 'pending');
  const recAfter = { ...rec, generated_until: m1.generated_until };

  assert.equal(materialize(recAfter, h, newId).txs.length, 0, 'rodar de novo não duplica');

  const m2 = materialize(recAfter, horizon('2026-12-15'), newId); // horizonte avança 2 meses
  assert.deepEqual(m2.txs.map((t) => t.data.date), ['2027-11-01', '2027-12-01']);
  assert.equal(m2.generated_until, '2027-12-15');

  assert.equal(materialize({ ...rec, active: false }, h, newId).txs.length, 0);
  assert.equal(materialize({ ...rec, end_date: '2026-12-31' }, h, newId).txs.length, 3);
});

test('materializar: exclusão não ressuscita', () => {
  const h = horizon('2026-10-15');
  const m1 = materialize(rec, h, newId);
  let set = m1.txs.map((t) => t.data.date);
  const saved = { ...rec, generated_until: m1.generated_until }; // a regra gravada
  set = set.filter((d) => d !== '2026-12-01'); // usuário exclui uma ocorrência já gerada
  const again = materialize(saved, h, newId);
  set.push(...again.txs.map((t) => t.data.date)); // reabrir o app / sincronizar
  assert.ok(!set.includes('2026-12-01'));
  assert.equal(set.length, 12);
  assert.equal(again.txs.length, 0);
});

test('materializar: from depois do end_date não regrava generated_until', () => {
  const r = { ...rec, end_date: '2026-12-31', generated_until: '2027-10-15' };
  const m = materialize(r, '2027-11-15', newId);
  assert.deepEqual([m.txs.length, m.generated_until], [0, '2027-10-15']);
});

test('occurrences: regra diária antiga (desde 2012) ainda devolve a janela de 2026', () => {
  const daily = { ...rec, frequency: 'daily', start_date: '2012-01-01' };
  const o = occurrences(daily, '2026-10-01', '2026-10-05');
  assert.deepEqual(o, ['2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05']);
  const w = occurrences({ ...daily, frequency: 'weekly', interval_n: 2, start_date: '2000-01-03' }, '2026-10-01', '2026-10-31');
  assert.ok(w.length >= 2 && w.every((d) => (Date.parse(d) - Date.parse('2000-01-03')) / 86400000 % 14 === 0));
  assert.deepEqual(occurrences({ ...rec, start_date: '2000-01-31' }, '2026-02-01', '2026-04-30'), ['2026-02-28', '2026-03-31', '2026-04-30']);
  assert.deepEqual(occurrences({ ...rec, frequency: 'yearly', start_date: '1990-02-28' }, '2026-01-01', '2027-12-31'), ['2026-02-28', '2027-02-28']);
});

test('materializar: no teto de 5000, generated_until é a última data gerada e as chamadas seguintes completam sem buracos', () => {
  const rule = { id: 'r', kind: 'expense', description: 'x', amount_cents: 1, account_id: 'a', category_id: null,
    frequency: 'daily', interval_n: 1, start_date: '2010-01-01', end_date: null, active: true, generated_until: null };
  const h = '2027-06-30';
  const all = [];
  let calls = 0;
  while (rule.generated_until !== h && calls < 10) {
    const m = materialize(rule, h, () => 'id' + all.length);
    assert.ok(m.txs.length <= 5000);
    if (rule.generated_until !== h && m.generated_until !== h) assert.equal(m.generated_until, m.txs.at(-1).data.date, 'não pula para o horizonte');
    all.push(...m.txs);
    rule.generated_until = m.generated_until;
    calls++;
  }
  assert.ok(calls >= 2, 'precisou de mais de uma chamada');
  const dates = all.map((t) => t.data.date);
  assert.equal(dates[0], '2010-01-01');
  assert.equal(dates.at(-1), h);
  for (let i = 1; i < dates.length; i++) assert.equal(dates[i], addDays(dates[i - 1], 1), 'sem buracos nem duplicatas');
});

test('limites do servidor: valor < 1e14 e datas 1900..2200', () => {
  assert.equal(parseMoney('999.999.999.999,99'), 99999999999999);
  assert.equal(parseMoney('1.000.000.000.000,00'), null);
  assert.equal(parseMoney('-1.000.000.000.000,00'), null);
  assert.equal(parseMoney('9'.repeat(40)), null);
  assert.equal(validCents(1e14), false);
  assert.equal(validCents(1e14 - 1), true);
  for (const ok of ['1900-01-01', '2200-12-31', '2026-02-28']) assert.equal(isValidISO(ok), true, ok);
  for (const bad of ['0050-01-01', '1899-12-31', '2201-01-01', '2026-02-30', '2026-1-1', '', null]) assert.equal(isValidISO(bad), false, String(bad));
});

test('datas fora do intervalo lançam erro em vez de virar 19xx', () => {
  assert.throws(() => parseISO('0050-01-01'));
  assert.throws(() => addDays('1900-01-01', -1), /fora do intervalo/);
  assert.throws(() => addMonths('2200-12-31', 1), /fora do intervalo/);
  assert.equal(addDays('2200-12-30', 1), '2200-12-31');
  // regra que sai do intervalo simplesmente acaba (não derruba a materialização)
  const rule = { frequency: 'yearly', interval_n: 1000, start_date: '2026-01-01', end_date: null };
  assert.deepEqual(occurrences(rule, '2026-01-01', '2200-12-31'), ['2026-01-01']);
});

test('saldos e visão do mês ignoram recusados (ids em `excluded`)', () => {
  const accs = [{ id: 'a', name: 'A', type: 'checking', initial_balance_cents: 1000 }];
  const t = (id, cents) => txDoc({ id, kind: 'expense', description: id, amount_cents: cents, date: '2026-10-10', status: 'paid', paid_at: '2026-10-10', account_id: 'a' });
  const txs = [t('ok', 100), t('rec', 500)];
  assert.equal(balances(accs, txs, '2026-10-31').current_cents, 400);
  assert.equal(balances(accs, txs, '2026-10-31', new Set(['rec'])).current_cents, 900);
  assert.equal(balances(accs, txs, '2026-10-31', new Set(['a'])).accounts.length, 0);
  const v = monthView(txs, '2026-10', 'all', '2026-10-15', new Set(), new Set(['rec']));
  assert.equal(v.rows.length, 2, 'continua na lista (marcado pela interface)');
  assert.equal(v.expense_cents, 100);
  assert.deepEqual(v.spending, [{ category_id: null, cents: 100 }]);
});

test('adjustment: diferença positiva, negativa, zero e saldo negativo', () => {
  assert.deepEqual(adjustment(600000, 500000), { kind: 'expense', amount_cents: 100000 });
  assert.deepEqual(adjustment(500000, 550000), { kind: 'income', amount_cents: 50000 });
  assert.equal(adjustment(500000, 500000), null);
  assert.deepEqual(adjustment(-20000, -5000), { kind: 'income', amount_cents: 15000 });
});

test('ajuste muda o saldo da conta, mas não os totais nem os gastos por categoria do mês', () => {
  const acc = [{ id: 'a', name: 'A', type: 'checking', initial_balance_cents: 0, archived: false }];
  const t = (o) => txDoc({ account_id: 'a', status: 'paid', paid_at: '2026-10-10', date: '2026-10-10', ...o });
  const txs = [
    { id: '1', ...t({ kind: 'income', description: 'Salário', amount_cents: 600000 }) },
    { id: '2', ...t({ kind: 'expense', description: 'Ajuste de saldo', amount_cents: 100000, category_id: 'sys', is_adjustment: true }) },
    // pendente/futuro não entra no saldo atual (e portanto na diferença)
    { id: '3', ...t({ kind: 'expense', description: 'Futuro', amount_cents: 999, status: 'pending', paid_at: null, date: '2026-12-01' }) },
  ];
  assert.equal(balances(acc, txs, '2026-10-31').accounts[0].current_cents, 500000);
  const v = monthView(txs, '2026-10', 'all', '2026-10-15');
  assert.equal(v.expense_cents, 0);
  assert.equal(v.income_cents, 600000);
  assert.deepEqual(v.spending, []);
  assert.equal(v.rows.length, 2); // o ajuste continua na lista
  // excluir o ajuste devolve o saldo anterior
  assert.equal(balances(acc, txs.filter((x) => x.id !== '2'), '2026-10-31').accounts[0].current_cents, 600000);
});

test('rhythm: ritmo em linguagem de leigo, com intervalo', () => {
  const r = (frequency, interval_n, start_date) => rhythm({ frequency, interval_n, start_date });
  assert.equal(r('monthly', 1, '2026-01-05'), 'Todo mês, dia 5');
  assert.equal(r('monthly', 2, '2026-01-31'), 'A cada 2 meses, dia 31');
  assert.equal(r('weekly', 1, '2026-11-23'), 'Toda semana, às segundas'); // 23/11/2026 é segunda
  assert.equal(r('weekly', 2, '2026-11-28'), 'A cada 2 semanas, aos sábados');
  assert.equal(r('yearly', 1, '2026-03-05'), 'Todo ano, em 05/03');
  assert.equal(r('daily', 1, '2026-03-05'), 'Todo dia');
  assert.equal(r('daily', 3, '2026-03-05'), 'A cada 3 dias');
});

test('recurrenceView: próximo vencimento, atraso, encerradas e resumo de 30 dias', () => {
  const today = '2026-11-27';
  const rec = (id, o = {}) => ({ id, kind: 'expense', description: id, amount_cents: 100, frequency: 'monthly', interval_n: 1, start_date: '2026-01-05', end_date: null, active: true, generated_until: '2027-11-27', ...o });
  let n = 0;
  const tx = (recurrence_id, date, o = {}) => ({ id: `t${++n}`, ...txDoc({ recurrence_id, date, amount_cents: 100, ...o }) });
  const recs = [
    rec('aluguel'),
    rec('condominio'),
    rec('salario', { kind: 'income' }),
    rec('desativada', { active: false }),
    rec('passou', { end_date: '2026-10-31' }),
    rec('cortada', { end_date: '2026-12-04' }), // metade antiga de um "este e os próximos": nada mais por vir
    rec('academia', { end_date: '2027-05-10' }),
  ];
  const txs = [
    tx('aluguel', '2026-12-05'), tx('aluguel', '2027-01-05'), tx('aluguel', '2026-11-05', { status: 'paid' }),
    tx('condominio', '2026-12-10'), tx('condominio', '2026-11-10'), tx('condominio', '2026-10-10'),
    tx('salario', '2026-11-27', { kind: 'income', amount_cents: 5000 }), tx('salario', '2026-12-27', { kind: 'income', amount_cents: 5000 }), tx('salario', '2026-12-28', { kind: 'income', amount_cents: 1 }),
    tx('passou', '2026-10-05'),
    { ...tx('academia', '2026-12-10'), id: 'recusado' },
    tx(null, '2026-12-01', { amount_cents: 999 }), // avulso: fora do resumo
  ];
  const v = recurrenceView(recs, txs, today, new Set(['recusado']));
  const row = (id) => v.rows.find((r) => r.rec.id === id);
  assert.deepEqual([row('aluguel').next, row('aluguel').overdue, row('aluguel').paid, row('aluguel').ended], ['2026-12-05', 0, 1, false]);
  assert.deepEqual([row('condominio').next, row('condominio').overdue, row('condominio').pending[0]], ['2026-12-10', 2, '2026-10-10']);
  assert.deepEqual(['desativada', 'passou', 'cortada', 'academia'].map((id) => row(id).ended), [true, true, true, false]);
  assert.equal(row('passou').overdue, 1, 'encerrada mantém o atrasado');
  assert.deepEqual(v.rows.filter((r) => !r.ended).map((r) => r.rec.id), ['condominio', 'salario', 'aluguel', 'academia'], 'atrasado primeiro, depois o que vence antes');
  // 30 dias = 27/11 a 26/12: salário de hoje entra, o de 27/12 não; aluguel 05/12 e condomínio 10/12; atrasados, recusado e avulso fora
  assert.deepEqual([v.income_cents, v.expense_cents], [5000, 200]);
  assert.deepEqual(recurrenceView([], txs, today), { rows: [], income_cents: 0, expense_cents: 0 });
});

test('recurrenceView: conta arquivada fica fora do resumo (como na aba Mês), mas a repetição continua listada', () => {
  const rec = { id: 'r', kind: 'expense', description: 'r', amount_cents: 200, frequency: 'monthly', interval_n: 1, start_date: '2026-01-05', end_date: null, active: true, generated_until: '2027-11-27' };
  const txs = [{ id: 'a', ...txDoc({ recurrence_id: 'r', date: '2026-12-05', amount_cents: 200, account_id: 'velha' }) }, { id: 'b', ...txDoc({ recurrence_id: 'r', date: '2026-12-06', amount_cents: 300, account_id: 'ativa' }) }];
  const v = recurrenceView([rec], txs, '2026-11-27', new Set(), new Set(['velha']));
  assert.equal(v.expense_cents, 300);
  assert.equal(v.rows[0].pending.length, 2);
});

test('nextOccurrence: primeira data do ritmo de uma data em diante, sem olhar a data final', () => {
  assert.equal(nextOccurrence(rule({}), '2026-02-01'), '2026-02-28'); // dia 31 encolhe em fevereiro
  assert.equal(nextOccurrence(rule({}), '2026-03-31'), '2026-03-31');
  assert.equal(nextOccurrence(rule({}), '2025-06-01'), '2026-01-31', 'antes do início: o início');
  assert.equal(nextOccurrence(rule({ end_date: '2026-02-01' }), '2026-03-01'), '2026-03-31');
  assert.equal(nextOccurrence(rule({ frequency: 'weekly', interval_n: 2, start_date: '2026-01-01' }), '2026-01-20'), '2026-01-29');
  assert.equal(nextOccurrence(rule({ frequency: 'yearly', interval_n: 1000 }), '2200-01-01'), null, 'passou de 2200');
  assert.equal(nextOccurrence(rule({}), '2026-02-30'), null, 'data inválida');
});

test('restartDate: próxima data do ritmo depois de hoje e da data final (padrão do "Repetir de novo")', () => {
  const r = (over) => rule({ start_date: '2026-08-05', ...over });
  assert.equal(restartDate(r({ end_date: '2026-11-26', active: false }), '2026-11-27'), '2026-12-05', 'encerrada ontem');
  assert.equal(restartDate(r({ active: false }), '2026-12-05'), '2026-12-05', 'sem data final: hoje vale');
  assert.equal(restartDate(r({ end_date: '2026-12-20' }), '2026-11-27'), '2027-01-05', 'data final ainda por vir: só depois dela');
  assert.equal(restartDate(r({ end_date: '2026-12-05' }), '2026-12-05'), '2027-01-05', 'termina hoje: hoje já é dela');
  assert.equal(restartDate(r({ frequency: 'daily', end_date: '2026-12-05' }), '2026-12-05'), '2026-12-06');
});

test('recentDescriptions: distintas, mais recentes primeiro, com teto', () => {
  const txs = [
    { description: 'Aluguel', date: '2026-01-05' },
    { description: 'Mercado ', date: '2026-03-01' },
    { description: 'mercado', date: '2026-02-01' },
    { description: '', date: '2026-04-01' },
    { description: 'Luz', date: '2026-02-10' },
  ];
  assert.deepEqual(recentDescriptions(txs), ['Mercado', 'Luz', 'Aluguel']);
  assert.deepEqual(recentDescriptions(txs, 2), ['Mercado', 'Luz']);
});

test('lastByDescription: mesmo tipo, descrição exata, a mais recente', () => {
  const txs = [
    { id: 'a', kind: 'expense', description: 'Mercado', date: '2026-01-01', category_id: 'c1' },
    { id: 'b', kind: 'expense', description: 'mercado ', date: '2026-02-01', category_id: 'c2' },
    { id: 'c', kind: 'income', description: 'Mercado', date: '2026-03-01' },
  ];
  assert.equal(lastByDescription(txs, ' MERCADO', 'expense').id, 'b');
  assert.equal(lastByDescription(txs, 'Mercado', 'income').id, 'c');
  assert.equal(lastByDescription(txs, 'Merc', 'expense'), null);
  assert.equal(lastByDescription(txs, '  ', 'expense'), null);
});

test('lastChoice: valida tipo e conta (sumida/arquivada cai na primeira ativa)', () => {
  const accs = [{ id: 'x', archived: true }, { id: 'y' }, { id: 'z' }];
  assert.deepEqual(lastChoice('{"kind":"income","accountId":"z"}', accs), { kind: 'income', accountId: 'z' });
  assert.deepEqual(lastChoice('{"kind":"income","accountId":"x"}', accs), { kind: 'income', accountId: 'y' });
  assert.deepEqual(lastChoice('{"kind":"bogus","accountId":"gone"}', accs), { kind: 'expense', accountId: 'y' });
  assert.deepEqual(lastChoice(null, accs), { kind: 'expense', accountId: 'y' });
  assert.deepEqual(lastChoice('{lixo', []), { kind: 'expense', accountId: undefined });
});

test('balanceSeries: dia a dia até hoje fecha no saldo atual e a projeção no previsto do mês', () => {
  const s = balanceSeries(accounts, txs, '2026-10-15');
  assert.equal(s.days, 31);
  assert.equal(s.actual.length, 15);
  assert.deepEqual(s.actual[0], [1, 105000]);
  assert.deepEqual(s.actual[4], [5, 605000]);
  assert.deepEqual(s.actual[9], [10, 455000]); // transferência entre ativas não muda o total
  assert.deepEqual(s.actual.at(-1), [15, balances(accounts, txs, '2026-10-15').current_cents]);
  assert.deepEqual(s.projected[0], [15, 455000]);
  assert.deepEqual(s.projected.at(-1), [31, balances(accounts, txs, '2026-10-31').projected_cents]);
  assert.deepEqual(s.projected.find(([d]) => d === 20), [20, 425000]);
});

test('balanceSeries: atrasado entra hoje, efetivado de mês anterior entra na largada, arquivada e recusado ficam fora', () => {
  const accs = [...accounts, { id: 'old', name: 'Velha', type: 'cash', initial_balance_cents: 999, archived: true }];
  const t = [
    ...txs,
    tx({ id: 7, kind: 'expense', amount_cents: 1000, date: '2026-09-01' }),
    tx({ id: 8, kind: 'income', amount_cents: 2000, date: '2026-09-02', status: 'paid' }),
    tx({ id: 9, kind: 'income', amount_cents: 7777, date: '2026-10-02', status: 'paid', account_id: 'old' }),
    tx({ id: 10, kind: 'income', amount_cents: 3000, date: '2026-10-03', status: 'paid' }),
  ];
  const s = balanceSeries(accs, t, '2026-10-15', new Set([10]));
  assert.deepEqual(s.actual[0], [1, 107000]);
  assert.deepEqual(s.projected[1], [15, s.actual.at(-1)[1] - 1000]);
  assert.equal(s.actual.at(-1)[1], balances(accs, t, '2026-10-15', new Set([10])).current_cents);
  assert.equal(s.projected.at(-1)[1], balances(accs, t, '2026-10-31', new Set([10])).projected_cents);
});
