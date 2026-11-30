// Aviso de conflito (issue #26), partes puras: o que muda entre "a sua" versão e "a de lá", e o encerramento de repetição.
import { money, fullDate } from './format.js';
import { rhythm } from './finance.js';

/**
 * A repetição `mine` (a deste aparelho) encerra ou encurta a que ficou valendo (`cur`)? Devolve `cur` com o encerramento
 * daqui (o resto fica como está lá), ou null se não há o que encerrar. É o que "Deixar como está" grava: os lançamentos
 * que a mesma ação tirou ou passou para outra repetição já foram aplicados, e a regra aberta voltaria a gerá-los em dobro.
 * Data final antes do início (o servidor recusa): a regra é desativada.
 */
export function closing(mine, cur) {
  const end = mine.end_date && (!cur.end_date || mine.end_date < cur.end_date) ? mine.end_date : cur.end_date ?? null;
  const fits = !end || end >= cur.start_date;
  const out = { ...cur, end_date: fits ? end : cur.end_date ?? null, active: cur.active && mine.active && fits };
  return out.end_date !== (cur.end_date ?? null) || out.active !== cur.active ? out : null;
}

/** Lançamento pendente que sobra depois do fim da repetição `rec` (depois da data final; sem ela, se a regra está desativada). */
export const beyond = (rec, t) => t.status === 'pending' && (rec.end_date ? t.date > rec.end_date : !rec.active);

const KIND = { income: 'receita', expense: 'despesa', transfer: 'transferência' };
const TYPE = { checking: 'conta corrente', cash: 'dinheiro', savings: 'poupança', investment: 'investimento' };
const text = (v) => (v ? `"${v}"` : 'vazio');
const date = (v) => (v ? fullDate(v) : 'sem data');
const yes = (v) => (v ? 'sim' : 'não');
// campo → [rótulo, formato]; `names` resolve conta e categoria
const FIELDS = {
  name: ['nome', text], description: ['descrição', text], amount_cents: ['valor', money], initial_balance_cents: ['saldo inicial', money],
  date: ['data', date], status: ['situação', (v) => (v === 'paid' ? 'efetivado' : 'pendente')], notes: ['notas', text],
  account_id: ['conta', 'account'], transfer_account_id: ['conta de destino', 'account'], category_id: ['categoria', 'category'],
  parent_id: ['categoria-mãe', 'category'], kind: ['tipo', (v) => KIND[v] ?? v], type: ['tipo de conta', (v) => TYPE[v] ?? v],
  archived: ['arquivada', yes], color: ['cor', text], start_date: ['início', date], end_date: ['data final', (v) => (v ? fullDate(v) : 'sem data final')],
  active: ['repetição', (v) => (v ? 'ativa' : 'encerrada')],
};

/**
 * Diferenças entre a versão deste aparelho (`mine`) e a que ficou valendo (`cur`), prontas para ler:
 * [{ label, mine, theirs }]. `names(kind, id)` dá o nome da conta/categoria. Ritmo (frequência + intervalo) vira uma linha só.
 * `recurrence_id` (o lançamento passou para outra repetição) não tem valor que se leia: vira uma linha sem valores.
 */
export function diffs(mine, cur, names = () => '') {
  if (!mine || !cur) return [];
  const differ = (k) => (mine[k] ?? null) !== (cur[k] ?? null);
  const out = Object.entries(FIELDS).filter(([k]) => differ(k)).map(([k, [label, f]]) => {
    const show = typeof f === 'string' ? (v) => (v ? names(f, v) || 'que não existe mais' : 'nenhuma') : f;
    return { label, mine: show(mine[k]), theirs: show(cur[k]) };
  });
  if (differ('frequency') || differ('interval_n')) out.push({ label: 'ritmo', mine: rhythm(mine), theirs: rhythm(cur) });
  if (differ('recurrence_id')) out.push({ label: 'a sua versão liga este lançamento a outra repetição' });
  return out;
}
