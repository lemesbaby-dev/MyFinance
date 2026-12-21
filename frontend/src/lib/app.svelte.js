// Estado do app (cópia local em memória) e todas as operações de escrita.
// Toda escrita vai para o IndexedDB + fila (sync.save/remove) e depois recarrega o estado:
// a interface nunca espera a rede.
import * as db from './db.js';
import * as sync from './sync.js';
import { uuidv7 } from './uuid.js';
import { materialize, validateRule, horizon, todayISO, txDoc, splitInstallments, addDays, validCents, isValidISO, balances, adjustment, nextOccurrence } from './finance.js';
import { fullDate } from './format.js';
import { beyond } from './conflict.js';

export const app = $state({
  ready: false,
  persisted: null, // o navegador prometeu não apagar os dados locais? (null = ainda não sabemos)
  synced: false, // já houve uma sincronização completa neste aparelho (evita oferecer "primeiros passos" antes de os dados chegarem)
  user: null,
  accounts: [], categories: [], recurrences: [], transactions: [],
  rejected: [],
  rejectedIds: new Set(), // ids de upserts recusados: ficam fora dos saldos e marcados na lista até descartar/corrigir
  status: { pending: 0, rejected: 0, conflicts: 0, online: true, syncing: false, error: '' },
});

const doc = (o) => {
  const { id, ...d } = o; // o id é a chave, não faz parte do documento
  return d;
};

// Item de gravação em lote (ver db.saveMany).
const put = (kind, id, data) => ({ kind, id, data });
const del = (kind, id) => ({ kind, id, remove: true });

async function load() {
  const [accounts, categories, recurrences, transactions, rejected] = await Promise.all([
    db.list('account'), db.list('category'), db.list('recurrence'), db.list('transaction'), db.getMeta('rejected', []),
  ]);
  // conflito (issue #26) não entra: nele a cópia local é a versão do servidor, que vale nos saldos
  const rejectedIds = new Set(rejected.filter((r) => r.action === 'upsert' && !r.conflict).map((r) => r.id));
  Object.assign(app, { accounts, categories, recurrences, transactions, rejected, rejectedIds });
}

// Recarrega o estado sem concorrência: uma execução em andamento + no máximo uma pendente.
let reloading = null;
let again = false;
export function reload() {
  if (reloading) { again = true; return reloading; }
  reloading = (async () => {
    try { do { again = false; await load(); } while (again); } finally { reloading = null; }
  })();
  return reloading;
}

// Operações que leem-e-regravam recorrências rodam uma por vez (senão duas extensões geram datas duplicadas).
let queue = Promise.resolve();
const serial = (fn) => {
  const p = queue.then(fn);
  queue = p.catch(() => {});
  return p;
};

// Espera o que estiver em andamento (usado antes de apagar a cópia local no logout).
export async function idle() {
  await queue;
  await reloading;
}

// Logout: nada do usuário anterior pode sobrar na memória.
export function clearApp() {
  Object.assign(app, { ready: false, synced: false, user: null, accounts: [], categories: [], recurrences: [], transactions: [], rejected: [], rejectedIds: new Set() });
}

// Cria as ocorrências que faltam (janela de 12 meses que rola a cada abertura/sincronização).
export const extendRecurrences = () => serial(async () => {
  const h = horizon(todayISO());
  const items = [];
  const rejected = await db.getMeta('rejected', []);
  for (const [rec, base] of await db.listRev('recurrence')) { // lê do banco: a cópia em memória pode estar velha
    // regra recusada espera o usuário (descartar ou salvar de novo): regravá-la aqui a reenviaria sozinha, todo dia
    // (aviso de conflito não segura: a cópia local já é a do servidor, e é ela que vale até o usuário escolher)
    if (rejected.some((r) => r.kind === 'recurrence' && r.id === rec.id && !r.conflict)) continue;
    const m = materialize(rec, h, uuidv7);
    if ((m.generated_until ?? '') <= (rec.generated_until ?? '')) continue; // nunca regrava com valor menor/igual
    // Só regrava a regra quando nasceu ocorrência (B1 do review do PR #38): regravar todo dia subia o `rev` dela em todo
    // aparelho que abrisse o app, e qualquer edição offline da repetição virava conflito. Sem ocorrência nova o
    // `generated_until` antigo serve igual: não há data da regra entre ele e o horizonte. Exceção, uma vez por regra: o
    // horizonte passou da data final (é o que a tela de Repetições usa para mostrar "encerrada").
    if (!m.txs.length && !(rec.end_date && (rec.generated_until ?? '') < rec.end_date && m.generated_until >= rec.end_date)) continue;
    // base: o rev da regra que foi LIDA aqui. Se a cópia local mudar entre esta leitura e a gravação (um pull no meio),
    // ou se a regra mudou em outro aparelho, o servidor recusa esta regravação (`stale`) em vez de deixá-la sobrescrever
    // descrição, valor ou data final com a cópia antiga; o app fica com a regra do servidor e estende de novo (issue #26).
    items.push(...m.txs.map((t) => put('transaction', t.id, t.data)), { ...put('recurrence', rec.id, { ...doc(rec), generated_until: m.generated_until }), base });
  }
  // auto: marca local da fila: `stale` não vira aviso, e numa ressincronização completa esta extensão é descartada e refeita (db.replaceAll)
  if (items.length) await sync.saveMany(items.map((i) => ({ ...i, auto: true })));
  await reload();
});

// Completa a ação do usuário depois de um conflito falso de repetição (B1 do review do PR #38; ver db.settle, `keep`).
// A edição dele foi reenviada sobre a versão que outro aparelho só tinha estendido, mas as ocorrências que esse aparelho
// gerou nessa extensão (pendentes com data depois do `generated_until` que este conhecia) não existiam aqui quando ele
// agiu. Agora que o pull as trouxe, recebem o que a ação teria feito com elas: saem se ficaram além do fim da repetição
// (encerrada, data final, "esta e as próximas": a regra nova gera essas datas) ou fora do ritmo novo; senão ganham os
// campos que ele mudou na regra (como em editar "todas"). Gravação `auto`: se alguém mexeu nelas, fica a de lá, sem aviso.
// O `generated_until` da base é o da última versão vinda do SERVIDOR (db.saveMany, `sgu`), e não o da cópia local: se
// este aparelho estendeu sem rede antes da ação, as datas que ele mesmo gerou também nasceram lá, com outro id.
// Issue #39: roda também sem conflito, quando a edição foi confirmada num aparelho que já tinha estendido sozinho (o outro
// pode ter gerado as mesmas datas no mesmo dia; ver db.settle). Aí `base.had` são os lançamentos que este aparelho já
// tinha: a ação já passou por eles, e só os que chegaram depois (os do outro aparelho) são acertados.
// Só depois de uma sincronização completa. Se a edição acabou em aviso (a regra mudou de novo), não há o que completar.
const SHARED = ['description', 'amount_cents', 'account_id', 'category_id'];
const sweepMerged = () => serial(async () => {
  const merged = await db.getMeta('merged', {});
  const ids = Object.keys(merged);
  if (!ids.length || (await db.pending())) return; // ainda há o que enviar (talvez a própria edição): fica para a próxima
  const [recs, txs, rejected] = await Promise.all([db.list('recurrence'), db.list('transaction'), db.getMeta('rejected', [])]);
  const items = [];
  for (const id of ids) {
    const rec = recs.find((r) => r.id === id);
    const base = merged[id];
    if (!rec || rejected.some((r) => r.kind === 'recurrence' && r.id === id)) continue;
    const moved = ['frequency', 'interval_n', 'start_date'].some((k) => rec[k] !== base[k]);
    const shared = Object.fromEntries(SHARED.filter((k) => (rec[k] ?? null) !== (base[k] ?? null)).map((k) => [k, rec[k]]));
    for (const t of txs) {
      if (t.recurrence_id !== id || t.status !== 'pending' || t.date <= (base.generated_until ?? '') || base.had?.includes(t.id)) continue;
      if (beyond(rec, t) || (moved && nextOccurrence(rec, t.date) !== t.date)) items.push(del('transaction', t.id));
      else if (Object.keys(shared).some((k) => (t[k] ?? null) !== shared[k])) items.push(put('transaction', t.id, { ...doc(t), ...shared }));
    }
  }
  if (items.length) await sync.saveMany(items.map((i) => ({ ...i, auto: true })));
  await db.dropMerged(ids);
});

// Issue #41. Sem rede, este aparelho gerou uma ocorrência e o usuário agiu nela ("só esta": editou, efetivou, excluiu);
// outro aparelho gerou a mesma data com outro id e enviou antes. A criação daqui voltou `conflict`, a cópia foi descartada
// e as operações do usuário foram junto (ver db.settle, `lost`). Agora que o pull trouxe a ocorrência que ficou (mesma
// repetição e mesma data), ela recebe o resultado final do usuário, como uma gravação normal dele (com `base_rev`: se
// mudar lá antes de chegar, o servidor responde `stale` e vira aviso). Só se ela ainda está como foi gerada (igual à que
// este aparelho gerou): se foi efetivada ou editada lá, nada é gravado e a versão daqui vira aviso em Mais, com as duas
// saídas de sempre. Uma vez só: a marca sai aqui, aplicando ou não.
// Não há o que fazer se a ocorrência daqui acabou entrando (o usuário a moveu de data ou de repetição: a operação dele
// chegou sozinha), se a de lá não existe mais, ou se já está como o usuário deixou.
const same = (a, b) => Object.keys({ ...a, ...b }).every((k) => (a[k] ?? null) === (b[k] ?? null));
const sweepLost = () => serial(async () => {
  const lost = await db.getMeta('lost', {});
  const ids = Object.keys(lost);
  if (!ids.length || (await db.pending())) return; // a fila ainda pode ter operação dessas ocorrências: fica para a próxima
  const txs = await db.listRev('transaction'); // com o rev lido: é a base da reaplicação (como em extendRecurrences)
  const items = [];
  const notices = [];
  for (const id of ids) {
    const { base, data } = lost[id];
    const [t, rev] = txs.find(([x]) => x.recurrence_id === base.recurrence_id && x.date === base.date) ?? [];
    if (!t || txs.some(([x]) => x.id === id) || (data && same(doc(t), data))) continue;
    // base: se um pull mudar a ocorrência entre esta leitura e a gravação, o servidor responde `stale` (aviso) em vez de
    // a reaplicação passar por cima do outro aparelho (S1 do review do PR #43)
    if (same(doc(t), base)) items.push({ ...(data ? put('transaction', t.id, data) : del('transaction', t.id)), base: rev });
    else notices.push(data
      ? { kind: 'transaction', id: t.id, action: 'upsert', label: data.description ?? '', conflict: true, data, error: 'mudou em outro aparelho antes de a sua alteração chegar; ficou valendo a de lá' }
      : { kind: 'transaction', id: t.id, action: 'delete', label: t.description ?? '', conflict: true, error: 'mudou em outro aparelho antes de a sua exclusão chegar; não foi excluído' });
  }
  if (items.length) await sync.saveMany(items);
  await db.dropLost(ids, notices);
  if (notices.length) app.status = { ...app.status, ...(await sync.status()) };
});

let started = false;

export async function init(user) {
  await db.ensureUser(user.id); // lança PENDING_OTHER_USER se sobraram alterações de outra conta
  await db.setMeta('userInfo', user);
  app.user = user;
  app.synced = await db.getMeta('synced', false);
  // Pede armazenamento persistente: sem isso o navegador pode apagar o IndexedDB em falta de espaço (e o Safari após ~7 dias).
  navigator.storage?.persist?.().then((p) => (app.persisted = p)).catch(() => {});
  await reload();
  // Não estende as recorrências aqui: a cópia local pode estar atrás do servidor, e regravar uma regra que outro
  // aparelho encerrou a reabriria (issue #29). Quem estende é o onStatus, depois da 1ª sincronização.
  app.status = await sync.status();
  if (!started) {
    started = true;
    listen(); // registra os ouvintes uma única vez e já dispara a 1ª sincronização
  } else sync.sync().catch(() => {});
  app.ready = true;
}

function listen() {
  sync.onStatus(async (s) => {
    app.status = s;
    await reload();
    if (s.syncing !== false) return;
    if (s.ok && !app.synced) { app.synced = true; await db.setMeta('synced', true); } // ok = push e pull completos (offline não conta)
    // Estende só depois do pull (chegaram regras, e encerramentos, de outro aparelho). Sem rede estende assim mesmo,
    // para o app seguir utilizável: o servidor não deixa a cópia antiga reabrir a regra, e numa ressincronização completa
    // esta extensão sai da fila (docs/02, "cópia antiga", com as limitações).
    // sweepLost primeiro: a ocorrência que o usuário efetivou não pode sair no acerto seguinte (ele só tira pendentes)
    if (s.ok) await sweepLost();
    if (s.ok) await sweepMerged(); // antes de estender: o que sai aqui pode ser gerado de novo pela regra certa
    if (s.ok || s.offline) await extendRecurrences();
  });
  sync.startAutoSync();
}

// ---------- contas ----------

export const saveAccount = async (id, f) => {
  if (!validCents(f.initial_balance_cents)) throw new Error('Saldo inicial inválido ou fora do limite.');
  await sync.save('account', id ?? uuidv7(), {
    name: f.name.trim(), type: f.type, initial_balance_cents: f.initial_balance_cents, archived: !!f.archived,
  });
  await reload();
};

export async function deleteAccount(id) {
  const used = app.transactions.some((t) => t.account_id === id || t.transfer_account_id === id) ||
    app.recurrences.some((r) => r.account_id === id);
  if (used) throw new Error('Esta conta tem lançamentos. Arquive-a em vez de excluir.');
  await sync.remove('account', id);
  await reload();
}

// ---------- categorias ----------

export const saveCategory = async (id, f) => {
  if (id && app.categories.find((c) => c.id === id)?.is_system) throw new Error('Categoria do sistema não pode ser editada.');
  await sync.save('category', id ?? uuidv7(), { name: f.name.trim(), kind: f.kind, parent_id: f.parent_id || null, color: f.color ?? '', is_system: false });
  await reload();
};

// O servidor não cascateia: o app solta as referências antes de excluir.
export async function deleteCategory(id) {
  if (app.categories.find((c) => c.id === id)?.is_system) throw new Error('Categoria do sistema não pode ser excluída.');
  await sync.saveMany([
    ...app.transactions.filter((x) => x.category_id === id).map((t) => put('transaction', t.id, { ...doc(t), category_id: null })),
    ...app.recurrences.filter((x) => x.category_id === id).map((r) => put('recurrence', r.id, { ...doc(r), category_id: null })),
    ...app.categories.filter((x) => x.parent_id === id).map((c) => put('category', c.id, { ...doc(c), parent_id: null })),
    del('category', id),
  ]);
  await reload();
}

// ---------- lançamentos ----------

// Mesmos limites do servidor: evita gravar localmente algo que ele vai recusar (e que ficaria "fantasma").
const checkTx = (cents, date) => {
  if (!validCents(cents) || cents <= 0) throw new Error('Valor inválido ou fora do limite.');
  if (!isValidISO(date)) throw new Error('Data inválida (use uma data entre 1900 e 2200).');
};

// O servidor só aceita um lançamento por repetição e data (índice único; excluídos não contam): mudar a data para a de
// outro de `siblings` viraria "recusado". Recusa antes de gravar, no campo.
const checkFreeDate = (tx, date, siblings) => {
  if (date !== tx.date && siblings.some((t) => t.id !== tx.id && t.date === date))
    fail('date', `Esta repetição já tem um lançamento em ${fullDate(date)}. Escolha outra data.`);
};

export async function saveTx(id, fields) {
  const old = id ? app.transactions.find((t) => t.id === id) : null;
  const d = txDoc({ ...(old ? doc(old) : {}), ...fields });
  checkTx(d.amount_cents, d.date);
  if (old?.recurrence_id) checkFreeDate(old, d.date, app.transactions.filter((t) => t.recurrence_id === old.recurrence_id));
  const tid = id ?? uuidv7();
  await sync.save('transaction', tid, d);
  await reload();
  return tid;
}

export async function setPaid(t, paid) {
  await sync.save('transaction', t.id, { ...doc(t), status: paid ? 'paid' : 'pending', paid_at: paid ? todayISO() : null });
  await reload();
}

export async function createInstallments(base, n) {
  checkTx(base.amount_cents, base.date);
  const group = uuidv7();
  await sync.saveMany(splitInstallments(base.amount_cents, n, base.date).map((p) => put('transaction', uuidv7(), txDoc({
    ...base, amount_cents: p.amount_cents, date: p.date, status: 'pending', paid_at: null,
    installment_no: p.no, installment_total: p.total, installment_group: group,
  }))));
  await reload();
}

// Regra nova + ocorrências numa transação só. `rec.generated_until` é o ponto de partida (null = desde o início).
// `extra` são itens que precisam ir junto (atomicidade); `id` permite religar algo à regra antes de ela existir.
async function addRecurrence(rec, extra = [], id = uuidv7()) {
  const m = materialize({ ...rec, id }, horizon(todayISO()), uuidv7);
  // A regra vai PRIMEIRO na fila: o servidor valida que `recurrence_id` existe, então os lançamentos
  // que a referenciam (novos ou religados em `extra`) só podem chegar depois dela.
  await sync.saveMany([
    put('recurrence', id, { ...rec, generated_until: m.generated_until }),
    ...extra,
    ...m.txs.map((t) => put('transaction', t.id, t.data)),
  ]);
}

export const createRecurrence = (f) => serial(async () => {
  checkTx(f.amount_cents, f.start_date);
  const rec = { kind: f.kind, description: f.description, amount_cents: f.amount_cents, account_id: f.account_id,
    category_id: f.category_id ?? null, frequency: f.frequency, interval_n: f.interval_n ?? 1, start_date: f.start_date,
    end_date: f.end_date || null, active: true, generated_until: null };
  validateRule(rec); // materialize não valida quando a data final já passou: sem isto a regra ficaria local e o servidor recusaria
  await addRecurrence(rec);
  await reload();
});

const pendingOf = (recId) => app.transactions.filter((t) => t.recurrence_id === recId && t.status === 'pending');
const RECURRING_FIELDS = ['description', 'amount_cents', 'account_id', 'category_id'];

/**
 * Edita um lançamento que veio de uma recorrência.
 *  one       só esta ocorrência (sempre, se ela já foi paga)
 *  all       a regra e as ocorrências pendentes (só os campos compartilhados que mudaram)
 *  following esta e as próximas: a regra antiga termina no dia anterior e as pendentes seguintes passam para uma cópia dela
 * A ocorrência clicada recebe sempre todas as `changes`.
 */
export const editRecurring = (tx, scope, changes) => serial(() => editOccurrence(tx, scope, changes));
// `ruleChanges`: campos compartilhados já decididos por quem chama (editRule compara com a regra, não com a ocorrência).
async function editOccurrence(tx, scope, changes, ruleChanges) {
  const rec = app.recurrences.find((r) => r.id === tx.recurrence_id);
  if (scope === 'one' || !rec || tx.status === 'paid') return saveTx(tx.id, changes);
  const base = doc(app.transactions.find((t) => t.id === tx.id) ?? tx);
  const shared = ruleChanges ?? Object.fromEntries(RECURRING_FIELDS.filter((k) => k in changes && (changes[k] ?? null) !== (tx[k] ?? null)).map((k) => [k, changes[k]]));
  const clicked = (extra) => put('transaction', tx.id, txDoc({ ...base, ...changes, ...extra }));
  const split = scope === 'following' && tx.date > rec.start_date;
  const next = pendingOf(rec.id).filter((t) => t.date > tx.date && t.id !== tx.id);
  // Com regra nova, a clicada só divide a regra com as seguintes (religadas); senão, com todas as da regra.
  checkFreeDate(tx, changes.date ?? tx.date, split ? next : app.transactions.filter((t) => t.recurrence_id === rec.id));
  if (split) {
    const nid = uuidv7();
    const eve = addDays(tx.date, -1);
    // As pendentes seguintes são religadas (não apagadas e regeradas): mantêm id, notas e edições individuais.
    // Por isso a regra nova herda o `generated_until` (nunca antes da clicada): só gera o que ainda não existia.
    await addRecurrence({ ...doc(rec), ...shared, generated_until: rec.generated_until > tx.date ? rec.generated_until : tx.date }, [
      // nunca depois da data final que já tinha (a clicada pode ter sido movida para além dela)
      put('recurrence', rec.id, { ...doc(rec), end_date: rec.end_date && rec.end_date < eve ? rec.end_date : eve }),
      ...next.map((t) => put('transaction', t.id, { ...doc(t), ...shared, recurrence_id: nid })),
      clicked({ recurrence_id: nid }),
    ], nid);
  } else { // 'all' (ou 'following' na primeira ocorrência, que é a regra inteira)
    const items = [clicked()];
    if (Object.keys(shared).length) {
      items.push(put('recurrence', rec.id, { ...doc(rec), ...shared }),
        ...pendingOf(rec.id).filter((t) => t.id !== tx.id).map((t) => put('transaction', t.id, { ...doc(t), ...shared })));
    }
    await sync.saveMany(items);
  }
  await reload();
}

const sharedChanges = (rec, changes) => Object.fromEntries(RECURRING_FIELDS.filter((k) => k in changes && (changes[k] ?? null) !== (rec[k] ?? null)).map((k) => [k, changes[k]]));

// Regra (gravada em `id`) + as ocorrências dela até o horizonte, pulando as datas em `taken` (já há lançamento ali).
function generate(id, rec, taken) {
  const m = materialize({ ...rec, id }, horizon(todayISO()), uuidv7);
  return {
    rule: put('recurrence', id, { ...rec, generated_until: m.generated_until }),
    txs: m.txs.filter((t) => !taken.has(t.data.date)).map((t) => put('transaction', t.id, t.data)),
  };
}

// Erro de validação que a tela mostra no próprio campo (`field`).
const fail = (field, msg) => { throw Object.assign(new Error(msg), { field }); };
const BAD_DATE = 'Data inválida (use uma data entre 1900 e 2200).';
// addDays na borda do calendário (1900..2200): o erro cru vira erro do campo.
const shift = (iso, n, field) => { try { return addDays(iso, n); } catch { return fail(field, 'Essa data está no limite do calendário (1900 e 2200). Escolha outra.'); } };

// Repetição "parecida" com `rec` valendo em `date`: mesma descrição, tipo e conta (valor, categoria e ritmo podem ser outros:
// é assim que fica a outra metade de uma repetição que mudou de dia e de valor juntos).
const alike = (a, b) => ['kind', 'description', 'account_id'].every((k) => a[k] === b[k]);
const similarRule = (rec, date) => app.recurrences.find((r) => r.active && (!r.end_date || r.end_date >= date) && alike(r, rec)) ?? null;

/**
 * Mudança de ritmo/dia (`frequency`, `interval_n`, `start_date` = novo dia, opcional) ou de data final (`end_date`).
 * Devolve null se nada disso muda; senão { items (uma gravação atômica), rhythm, gone, edited, paid, similar }.
 *  ritmo/dia  as datas mudam, então religar as pendentes não serve: de `from` em diante as pendentes saem e uma regra nova gera
 *             as novas; a antiga termina na véspera. Antes de `from` e efetivadas não mudam.
 *             Sem `start_date` o dia fica: a sequência nova começa na próxima data do ritmo atual de `from` em diante.
 *             Com `start_date` ela começa nessa data, mesmo que seja uma data do ritmo atual (mais tarde: pula as do meio).
 *             Antes de `from` só vale se não há pendente entre as duas (senão o mês dobraria ou atrasadas seriam trocadas),
 *             nem pendente de uma parecida com data final (a outra metade de uma divisão) dali até o início desta regra.
 *             Nunca antes de hoje; com `from` numa atrasada, nunca antes de `from` nem do início da regra (nasceriam atrasados em massa).
 *             Sem nada para guardar na antiga, ela mesma muda (não sobra regra vazia).
 *  data final só a regra: saem as pendentes depois dela, ou nascem as que faltavam.
 * `gone`: pendentes que saem; `edited`: quantas delas têm nota ou foram mudadas à mão; `paid`: efetivadas do começo da
 * sequência nova em diante, fora das datas dela (ficam como estão: o mês delas pode ficar com dois lançamentos). Contam, e
 * ocupam a data, também as efetivadas de uma parecida com data final ou encerrada (a metade antiga guarda as pagas adiantado);
 * `similar`: a data final sai ou vai mais longe e já há uma repetição parecida valendo depois dela (a outra metade de uma
 * divisão). A tela avisa antes de gravar.
 */
function schedulePlan(rec, from, c, shared = {}) {
  const sched = { frequency: c.frequency ?? rec.frequency, interval_n: c.interval_n ?? rec.interval_n, end_date: 'end_date' in c ? c.end_date || null : rec.end_date ?? null };
  const same = nextOccurrence(rec, from) ?? from;
  const start = c.start_date || same;
  if (!isValidISO(start)) fail(c.start_date && 'start', BAD_DATE);
  // O novo dia vale sempre que muda alguma data: é outra que a mantida, ou a mesma num dia que a regra só alcança encolhendo (31 → 28/02).
  const rhythm = sched.frequency !== rec.frequency || sched.interval_n !== rec.interval_n ||
    (!!c.start_date && (start !== same || nextOccurrence({ ...rec, start_date: start }, shift(start, 1, 'start')) !== nextOccurrence(rec, shift(start, 1, 'start'))));
  if (!rhythm && sched.end_date === (rec.end_date ?? null)) return null;
  const today = todayISO();
  if (!rec.active || (rec.end_date && rec.end_date < today)) throw new Error('Esta repetição está encerrada. Use "Repetir de novo".');
  if (sched.end_date && !isValidISO(sched.end_date)) fail('end', BAD_DATE);
  if (sched.end_date && sched.end_date !== rec.end_date && sched.end_date < today) fail('end', 'A data final não pode ser antes de hoje. Para parar agora, use "Encerrar repetição".');
  if (sched.end_date && sched.end_date < (rhythm ? start : rec.start_date)) fail('end', `A data final não pode ser antes ${rhythm ? `do primeiro lançamento novo (${fullDate(start)})` : 'do início da repetição'}.`);
  const begin = from > rec.start_date ? from : rec.start_date; // de onde esta regra vale para a mudança
  if (rhythm && c.start_date) {
    const floor = begin < today ? begin : today;
    if (start < floor) fail('start', floor === today ? 'Escolha uma data de hoje em diante. Para mudar lançamentos atrasados, mude a partir da data deles.'
      : `Escolha de ${fullDate(floor)} em diante: o novo dia não pode vir antes ${floor === from ? 'da data de "Mudar a partir de"' : 'do início da repetição'}.`);
  }
  const mine = app.transactions.filter((t) => t.recurrence_id === rec.id);
  if (rhythm && mine.some((t) => t.status === 'pending' && t.date >= start && t.date < from))
    fail('start', `Há lançamento pendente entre essa data e a de "Mudar a partir de". Escolha de ${fullDate(from)} em diante, ou mude a partir de uma data anterior.`);
  // O mesmo com a outra metade de uma divisão (parecida, com data final): os pendentes dela não saem daqui, então o mês dobraria.
  const half = rhythm && start < begin && app.recurrences.find((r) => r.id !== rec.id && r.end_date && alike(r, rec) &&
    app.transactions.some((t) => t.recurrence_id === r.id && t.status === 'pending' && t.date >= start && t.date < begin));
  if (half) fail('start', `Antes de ${fullDate(begin)} já há lançamento pendente da repetição que vai até ${fullDate(half.end_date)}. Para mudar o dia desses, abra aquela repetição e mude lá; aqui, escolha de ${fullDate(begin)} em diante.`);
  const cut = start < from ? start : from;
  const gone = mine.filter((t) => t.status === 'pending' && (rhythm ? t.date >= cut : sched.end_date && t.date > sched.end_date));
  const keep = mine.filter((t) => !gone.includes(t));
  // Efetivadas de uma parecida com data final ou encerrada (pagas adiantado na metade antiga de uma divisão): a data já está ocupada.
  const held = [...keep, ...app.transactions.filter((t) => t.status === 'paid' && t.recurrence_id !== rec.id &&
    app.recurrences.some((r) => r.id === t.recurrence_id && alike(r, rec) && (r.end_date || !r.active)))];
  const taken = new Set(held.map((t) => t.date));
  const edited = gone.filter((t) => t.notes || nextOccurrence(rec, t.date) !== t.date || RECURRING_FIELDS.some((k) => (t[k] ?? null) !== (rec[k] ?? null))).length;
  const similar = rec.end_date && (!sched.end_date || sched.end_date > rec.end_date) ? similarRule(rec, addDays(rec.end_date, 1)) : null;
  let paid = 0;
  let rules;
  let g;
  if (rhythm) {
    const next = { ...doc(rec), ...shared, ...sched, start_date: start, generated_until: null };
    validateRule(next);
    paid = held.filter((t) => t.date >= start && nextOccurrence(next, t.date) !== t.date).length; // em `held`, de `cut` em diante só há efetivadas
    g = generate(keep.length ? uuidv7() : rec.id, next, taken);
    // A antiga termina na véspera do corte: nunca antes do início (o servidor recusa; aí ela é desativada) nem depois da data final que já tinha.
    const eve = shift(cut, -1, cut === from ? 'from' : 'start');
    const end = [rec.start_date, rec.end_date && rec.end_date < eve ? rec.end_date : eve].sort().at(-1);
    rules = keep.length ? [g.rule, put('recurrence', rec.id, { ...doc(rec), end_date: end, active: eve >= rec.start_date })] : [g.rule];
  } else {
    // O que ficava depois da data final antiga nunca foi gerado: a geração recomeça dela (e não de `generated_until`, que pode ter passado).
    const next = { ...doc(rec), end_date: sched.end_date, generated_until: rec.end_date && (rec.generated_until ?? '') > rec.end_date ? rec.end_date : rec.generated_until ?? null };
    validateRule(next);
    g = generate(rec.id, next, taken);
    rules = [g.rule];
  }
  // Regras primeiro (o servidor exige a regra antes de quem a cita); exclusões antes das novas (índice único por regra e data).
  return { items: [...rules, ...gone.map((t) => del('transaction', t.id)), ...g.txs], rhythm, gone: gone.length, edited, paid, similar };
}

/** O que `editRule` vai fazer ao mudar ritmo/dia/data final: { rhythm, gone, edited, paid, similar } (ver schedulePlan), ou null se nada disso muda. Não grava. */
export function scheduleImpact(id, from, changes) {
  const rec = app.recurrences.find((r) => r.id === id);
  const p = rec && schedulePlan(rec, from, changes);
  return p ? { rhythm: p.rhythm, gone: p.gone, edited: p.edited, paid: p.paid, similar: p.similar } : null;
}

/**
 * Edita pela regra (tela de Repetições): mudam a regra e as pendentes com data >= `from`; as anteriores e as efetivadas não.
 * Valor, descrição, conta e categoria reaproveitam editRecurring: `all` se não há pendente antes de `from`, senão `following`
 * a partir da primeira pendente dali. Ritmo, dia e data final: ver schedulePlan (com ritmo novo, esses campos já vão na regra nova).
 */
export const editRule = (id, from, changes) => serial(async () => {
  let rec = app.recurrences.find((r) => r.id === id);
  if (!rec) return;
  const shared = sharedChanges(rec, changes);
  const plan = schedulePlan(rec, from, changes, shared);
  if (!plan && !Object.keys(shared).length) return;
  checkTx(shared.amount_cents ?? rec.amount_cents, rec.start_date);
  if (plan) {
    await sync.saveMany(plan.items);
    await reload();
    if (plan.rhythm || !Object.keys(shared).length) return;
    rec = app.recurrences.find((r) => r.id === id); // a data final já foi gravada; os outros campos seguem o caminho de sempre
  }
  const mine = pendingOf(id).sort((a, b) => a.date.localeCompare(b.date));
  const tx = mine.find((t) => t.date >= from);
  if (tx) return editOccurrence(tx, tx === mine[0] ? 'all' : 'following', shared, shared);
  await sync.save('recurrence', id, { ...doc(rec), ...shared }); // nada pendente dali em diante: vale para o que ainda for gerado
  await reload();
});

/**
 * Valida o recomeço do "Repetir de novo" (data inválida ou antes de hoje: erro no campo; conta arquivada: erro geral) e devolve
 * a repetição parecida (ver similarRule) que vale em `start`, ou null. Com parecida, a tela pede confirmação antes de gravar:
 * pode ser toque dobrado, a própria ainda valendo, ou a outra metade de uma repetição que mudou de dia/ritmo (o mesmo aluguel
 * sairia duas vezes), mas também podem ser duas contas iguais de verdade.
 */
export function repeatCheck(id, start) {
  const rec = app.recurrences.find((r) => r.id === id);
  if (!rec) return null;
  if (!isValidISO(start)) fail('again', BAD_DATE);
  if (app.accounts.find((a) => a.id === rec.account_id)?.archived) throw new Error('A conta desta repetição está arquivada. Para repetir de novo, desarquive a conta na aba Contas.');
  if (start < todayISO()) fail('again', 'Escolha uma data de hoje em diante.'); // no passado nasceriam atrasados de uma vez (milhares, numa diária)
  return similarRule(rec, start);
}

/**
 * "Repetir de novo": repetição NOVA com os mesmos dados a partir de `start`, sem data final. A encerrada não é regravada
 * (guarda o histórico). Datas em que ela já tem lançamento não nascem de novo. Com uma parecida valendo (ver repeatCheck)
 * só grava com `confirmed` (o usuário viu qual é e quis assim).
 */
export const repeatAgain = (id, start, confirmed = false) => serial(async () => {
  const rec = app.recurrences.find((r) => r.id === id);
  if (!rec) return;
  if (repeatCheck(id, start) && !confirmed) throw new Error('Já existe uma repetição parecida valendo nessa data.');
  const g = generate(uuidv7(), { ...doc(rec), start_date: start, end_date: null, active: true, generated_until: null },
    new Set(app.transactions.filter((t) => t.recurrence_id === id).map((t) => t.date)));
  await sync.saveMany([g.rule, ...g.txs]);
  await reload();
});

/**
 * Encerra a repetição: saem as pendentes de hoje em diante; as atrasadas (data < hoje) e as efetivadas ficam.
 * Grava `end_date` (ontem; nunca antes do início, que o servidor recusa, nem depois de uma data final que já existia)
 * e desativa: nada mais é gerado. Já encerrada e sem nada a tirar: não grava de novo.
 */
export const endRecurrence = (id) => serial(async () => {
  const rec = app.recurrences.find((r) => r.id === id);
  if (!rec) return;
  const today = todayISO();
  const last = addDays(today, -1);
  const end = [rec.start_date, rec.end_date && rec.end_date < last ? rec.end_date : last].sort().at(-1);
  const gone = pendingOf(id).filter((t) => t.date >= today).map((t) => del('transaction', t.id));
  if (!gone.length && !rec.active && rec.end_date === end) return;
  await sync.saveMany([...gone, put('recurrence', id, { ...doc(rec), active: false, end_date: end })]);
  await reload();
});

/** Exclui um lançamento de recorrência: só esta, esta e as próximas, ou todas as pendentes (e encerra a regra). */
export const deleteRecurring = (tx, scope) => serial(async () => {
  const rec = app.recurrences.find((r) => r.id === tx.recurrence_id);
  if (scope === 'one' || !rec || tx.status === 'paid') {
    await sync.remove('transaction', tx.id);
  } else {
    const from = scope === 'following' ? tx.date : '0000-01-01';
    const gone = pendingOf(rec.id).filter((t) => t.date >= from || t.id === tx.id);
    const end = scope === 'following' ? addDays(tx.date, -1) : null;
    const ended = end && end >= rec.start_date ? { end_date: end } : { active: false };
    await sync.saveMany([...gone.map((t) => del('transaction', t.id)), put('recurrence', rec.id, { ...doc(rec), ...ended })]);
  }
  await reload();
});

// Ids fixos: dois aparelhos offline criando "Ajuste de saldo" gravam o MESMO documento (nunca duplica).
export const adjustCategoryId = (kind) => `sys-adjust-${kind}`;

/** Saldo atual da conta: o mesmo `balances().current_cents` do card (só efetivados). */
export const currentBalance = (id) =>
  balances(app.accounts, app.transactions, todayISO(), app.rejectedIds).all.find((a) => a.id === id)?.current_cents ?? 0;

/**
 * Lança a diferença entre o saldo real (banco) e o saldo atual da conta como receita/despesa já efetivada.
 * Devolve { id, kind, amount_cents } do lançamento criado, ou null se o saldo já confere.
 * Saldo atual: ver currentBalance.
 */
export async function adjustAccount(accountId, realCents, { date = todayISO(), categoryId = '' } = {}) {
  const acc = app.accounts.find((a) => a.id === accountId);
  if (!acc || acc.archived) throw new Error('Conta indisponível para ajuste.');
  if (!validCents(realCents)) throw new Error('Saldo inválido ou fora do limite.');
  if (!isValidISO(date)) throw new Error('Data inválida (use uma data entre 1900 e 2200).');
  const adj = adjustment(currentBalance(accountId), realCents);
  if (!adj) return null;
  checkTx(adj.amount_cents, date);
  const sysId = adjustCategoryId(adj.kind);
  const items = [];
  if (!categoryId) {
    categoryId = sysId;
    if (!app.categories.some((c) => c.id === sysId)) items.push(put('category', sysId, { name: 'Ajuste de saldo', kind: adj.kind, parent_id: null, color: '', is_system: true }));
  }
  const id = uuidv7();
  items.push(put('transaction', id, txDoc({
    ...adj, description: 'Ajuste de saldo', date, status: 'paid', paid_at: date, account_id: accountId, category_id: categoryId, is_adjustment: true,
  })));
  await sync.saveMany(items);
  await reload();
  return { id, ...adj };
}

export async function deleteTx(tx) {
  await sync.remove('transaction', tx.id);
  await reload();
}

// "Desfazer" de uma exclusão (issue #44): volta com id NOVO e o mesmo conteúdo. O mesmo id não serve: o servidor não
// revive um excluído (exclusão vence edição, `gone`) e a cópia ficaria só neste aparelho.
export const restoreTx = ({ id, ...d }) => saveTx(null, d);

// ---------- sincronização ----------

// "Descartar" (recusado) ou "Deixar como está" (conflito): nunca grava nada. Num conflito a versão deste aparelho é
// descartada e fica valendo a do servidor, que já é a cópia local. Se a ação tinha gravado outros itens (aviso `partial`),
// ela fica pela metade e o usuário a refaz, agora sobre a versão em dia (N1 do re-review do PR #38).
export async function dismissRejected(i) {
  await db.dismissRejectedAt(i);
  await reload();
  sync.sync().catch(() => {});
}

// Conflito (issue #26), "usar a minha": regrava a versão deste aparelho (ou refaz a exclusão) sobre a que ficou valendo
// e tira o aviso na mesma transação (`resolve`, ver db.saveMany). Repetição: saem junto as pendentes além do fim da versão
// daqui. A ação que a encerrou já tinha tirado (ou passado para outra repetição) as que existiam, então o que há ali nasceu
// depois, de uma extensão feita sobre a regra ainda aberta, e repetiria o que a outra repetição gera.
export async function keepMine(i) {
  const r = $state.snapshot(app.rejected[i]); // objeto puro: o IndexedDB não clona o proxy do estado
  if (!r?.conflict) return;
  const gone = r.action === 'upsert' && r.kind === 'recurrence' ? app.transactions.filter((t) => t.recurrence_id === r.id && beyond(r.data, t)) : [];
  await sync.saveMany([{ ...(r.action === 'delete' ? del(r.kind, r.id) : put(r.kind, r.id, r.data)), resolve: true }, ...gone.map((t) => del('transaction', t.id))]);
  await reload();
}
