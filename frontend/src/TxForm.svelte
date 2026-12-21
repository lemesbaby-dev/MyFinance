<script>
  import { untrack } from 'svelte';
  import { app, saveTx, deleteTx, createInstallments, createRecurrence, editRecurring } from './lib/app.svelte.js';
  import { MAX_INSTALLMENTS, MAX_INTERVAL, isValidISO, todayISO, recentDescriptions, lastByDescription, lastChoice } from './lib/finance.js';
  import Scope from './Scope.svelte';
  import FormSheet from './ui/FormSheet.svelte';
  import Segmented from './ui/Segmented.svelte';
  import MoneyInput from './ui/MoneyInput.svelte';
  import TextInput from './ui/TextInput.svelte';
  import Select from './ui/Select.svelte';
  import DatePicker from './ui/DatePicker.svelte';
  import Switch from './ui/Switch.svelte';
  import { toast } from './ui/toast.js';

  // tx = lançamento existente (edição); sem tx = novo. repeating: o novo já abre repetindo (subaba Repetições).
  let { tx = null, onclose, repeating = false } = $props();

  const LAST = 'mf.last';
  // Novo lançamento abre com o último tipo e conta usados; edição nunca.
  /* svelte-ignore state_referenced_locally */
  const last = tx ? null : lastChoice((() => { try { return localStorage.getItem(LAST); } catch { return null; } })(), app.accounts);
  const editing = $derived(!!tx);
  const recurring = $derived(!!tx?.recurrence_id);
  /* svelte-ignore state_referenced_locally */
  let kind = $state(tx?.kind ?? last.kind);
  /* svelte-ignore state_referenced_locally */
  let amount = $state(tx?.amount_cents ?? 0); // centavos (MoneyInput)
  /* svelte-ignore state_referenced_locally */
  let description = $state(tx?.description ?? '');
  /* svelte-ignore state_referenced_locally */
  let date = $state(tx?.date ?? todayISO());
  /* svelte-ignore state_referenced_locally */
  let accountId = $state(tx?.account_id ?? last.accountId);
  /* svelte-ignore state_referenced_locally */
  let toAccountId = $state(tx?.transfer_account_id ?? app.accounts.find((a) => !a.archived && a.id !== accountId)?.id);
  /* svelte-ignore state_referenced_locally */
  let categoryId = $state(tx?.category_id ?? '');
  /* svelte-ignore state_referenced_locally */
  let done = $state(tx?.status === 'paid');
  /* svelte-ignore state_referenced_locally */
  let repeat = $state(repeating ? 'monthly' : 'none'); // none | daily | weekly | monthly | yearly
  let installments = $state(1);
  let interval = $state(1); // repete a cada N dias/semanas/meses/anos
  let endDate = $state(''); // fim opcional da repetição
  /* svelte-ignore state_referenced_locally */
  let notes = $state(tx?.notes ?? '');
  const uid = $props.id();
  let error = $state('');
  let errField = $state(''); // campo do erro de validação; vazio = erro geral (Banner)
  let busy = $state(false);
  let askScope = $state(false);

  const accounts = $derived(app.accounts.filter((a) => !a.archived || a.id === tx?.account_id));
  const cats = $derived(app.categories.filter((c) => c.kind === kind));
  const KINDS = [['expense', 'Despesa'], ['income', 'Receita'], ['transfer', 'Transferência']];
  const REPEATS = [['none', 'Não repete'], ['monthly', 'Todo mês'], ['weekly', 'Toda semana'], ['yearly', 'Todo ano'], ['daily', 'Todo dia']];
  const UNITS = { daily: 'dias', weekly: 'semanas', monthly: 'meses', yearly: 'anos' };
  const repeats = $derived(!editing && kind !== 'transfer' && repeat !== 'none');
  const accOpts = $derived(accounts.map((a) => [a.id, a.name]));
  const catOpts = $derived([['', 'Sem categoria'], ...cats.map((c) => [c.id, c.name])]);
  const suggestions = $derived(editing ? [] : recentDescriptions(app.transactions));
  // Descrição igual a uma já usada e categoria ainda vazia: copia categoria e conta da mais recente.
  $effect(() => {
    const d = description, k = kind;
    if (editing || k === 'transfer') return;
    untrack(() => {
      if (categoryId) return;
      const hit = lastByDescription(app.transactions, d, k);
      if (!hit) return;
      if (cats.some((c) => c.id === hit.category_id)) categoryId = hit.category_id;
      if (accounts.some((a) => a.id === hit.account_id && !a.archived)) accountId = hit.account_id;
    });
  });
  const err = (f) => (errField === f ? error : '');
  const doneLabel = $derived(kind === 'income' ? 'Já recebi' : kind === 'transfer' ? 'Já transferi' : 'Já paguei');

  const bad = (field, msg) => Object.assign(new Error(msg), { field });
  function fields() {
    const cents = amount;
    if (cents <= 0) throw bad('amount', 'Informe um valor maior que zero.');
    if (!isValidISO(date)) throw bad('date', 'Data inválida. Use uma data entre 1900 e 2200.');
    if (!accountId) throw bad('', 'Crie uma conta primeiro (aba Contas).');
    if (kind === 'transfer' && (!toAccountId || toAccountId === accountId)) throw bad('to', 'Escolha uma conta de destino diferente.');
    if (!editing && kind === 'expense' && repeat === 'none' && !(Number.isInteger(+installments) && installments >= 1 && installments <= MAX_INSTALLMENTS)) throw bad('installments', `Parcelas: informe de 1 a ${MAX_INSTALLMENTS}.`);
    if (repeats && !(Number.isInteger(+interval) && interval >= 1 && interval <= MAX_INTERVAL)) throw bad('interval', `Informe um número inteiro de 1 a ${MAX_INTERVAL}.`);
    if (repeats && endDate && !isValidISO(endDate)) throw bad('end', 'Data inválida. Use uma data entre 1900 e 2200.');
    if (repeats && endDate && endDate < date) throw bad('end', 'A data final não pode ser antes da primeira data.');
    const d = description.trim() || (kind === 'transfer' ? 'Transferência' : '');
    if (!d) throw bad('description', 'Informe a descrição.');
    return {
      kind, description: d, amount_cents: cents, date, account_id: accountId,
      transfer_account_id: kind === 'transfer' ? toAccountId : null,
      category_id: kind !== 'transfer' && categoryId ? categoryId : null,
      // mudou tipo ou categoria do ajuste: deixa de ser ajuste (volta a entrar nos totais)
      notes: notes.trim(),
      is_adjustment: !!tx?.is_adjustment && kind === tx.kind && (categoryId || null) === tx.category_id,
    };
  }

  const paidFields = (f) => ({ ...f, status: done ? 'paid' : 'pending', paid_at: done ? (tx?.paid_at ?? date) : null });

  // fn devolve o desfazer, quando há um simples: novo = excluir; edição = regravar como estava.
  async function run(fn) {
    busy = true; error = ''; errField = '';
    try {
      const undo = await fn();
      if (!editing) try { localStorage.setItem(LAST, JSON.stringify({ kind, accountId })); } catch { /* sem armazenamento: só não lembra */ }
      onclose();
      toast('Lançamento salvo', { tone: 'ok', ...(undo && { actionLabel: 'Desfazer', onaction: () => undo().catch(() => {}) }) });
    } catch (e) { error = e.message; errField = e.field ?? ''; } finally { busy = false; }
  }

  function submit(e) {
    e.preventDefault();
    let f;
    error = ''; errField = '';
    try { f = fields(); } catch (err) { error = err.message; errField = err.field ?? ''; return; }
    if (editing && recurring && tx.status === 'pending') { askScope = true; return; } // paga: só esta, sem perguntar
    run(async () => {
      if (editing) { const undo = revert(); await saveTx(tx.id, paidFields(f)); return undo; }
      if (kind !== 'transfer' && repeat !== 'none') {
        await createRecurrence({ ...f, frequency: repeat, interval_n: Number(interval), start_date: date, end_date: endDate || null });
        return;
      }
      if (kind === 'expense' && installments > 1) { await createInstallments(f, Number(installments)); return; }
      const id = await saveTx(null, paidFields(f));
      return () => deleteTx({ id });
    });
  }

  const revert = () => { const { id, ...old } = $state.snapshot(tx); return () => saveTx(id, old); };

  // só "só esta" tem desfazer simples; "esta e as próximas"/"todas" mexem na regra e em várias ocorrências
  function pickScope(scope) {
    askScope = false;
    run(async () => { const undo = scope === 'one' && revert(); await editRecurring(tx, scope, paidFields(fields())); return undo; });
  }
</script>

<FormSheet title={editing ? 'Editar lançamento' : 'Novo lançamento'} {onclose} onsubmit={submit} {busy} error={errField ? '' : error}>
  <Segmented label="Tipo" options={KINDS} bind:value={kind} onchange={() => { categoryId = ''; installments = 1; repeat = 'none'; }} />

  <MoneyInput label="Valor (R$)" bind:value={amount} error={err('amount')} />
  <TextInput label="Descrição" bind:value={description} maxlength="200" placeholder={kind === 'income' ? 'Ex.: Salário' : 'Ex.: Aluguel'} error={err('description')} list={suggestions.length ? `${uid}-desc` : undefined} />
  {#if suggestions.length}<datalist id="{uid}-desc">{#each suggestions as s (s)}<option value={s}></option>{/each}</datalist>{/if}
  <DatePicker label={kind === 'income' ? 'Data de recebimento' : 'Vencimento'} bind:value={date} error={err('date')} />

  <Select label={kind === 'transfer' ? 'Sai da conta' : 'Conta'} bind:value={accountId} options={accOpts} />

  {#if kind === 'transfer'}
    <Select label="Entra na conta" bind:value={toAccountId} options={accOpts} error={err('to')} />
  {:else}
    <Select label="Categoria" bind:value={categoryId} options={catOpts} />
    {#if !editing}
      <Select label="Repetir" bind:value={repeat} options={REPEATS} help={repeat !== 'none' ? 'Notas ficam em cada lançamento: para anotar, edite um deles depois de salvar.' : ''} />
      {#if repeat !== 'none'}
        <TextInput label="A cada quantos {UNITS[repeat]}" type="number" min="1" max={MAX_INTERVAL} inputmode="numeric" bind:value={interval} help="1 = {REPEATS.find((r) => r[0] === repeat)[1].toLowerCase()}" error={err('interval')} />
        <DatePicker label="Termina em" bind:value={endDate} clearable placeholder="Sem data final" help="Opcional. O último lançamento é até essa data." error={err('end')} />
      {/if}
      {#if kind === 'expense' && repeat === 'none'}
        <TextInput label="Parcelas" type="number" min="1" max={MAX_INSTALLMENTS} bind:value={installments} error={err('installments')} />
      {/if}
    {/if}
  {/if}

  {#if !repeats}
    <TextInput label="Notas" multiline bind:value={notes} maxlength="2000" help={!editing && installments > 1 ? 'Opcional. Vai em todas as parcelas.' : 'Opcional'} />
  {/if}

  {#if editing || (repeat === 'none' && installments <= 1)}
    <div class="opt"><span id="{uid}-done">{doneLabel}</span><Switch bind:checked={done} labelledby="{uid}-done" /></div>
  {/if}
  {#if recurring}<p class="note">{tx.status === 'paid' ? 'Faz parte de uma repetição, mas já foi efetivado: a mudança vale só para este lançamento.' : 'Faz parte de uma repetição: ao salvar, você escolhe quais lançamentos mudam.'}</p>{/if}
</FormSheet>

{#if askScope}
  <Scope verb="Salvar" onpick={pickScope} onclose={() => (askScope = false)} />
{/if}

<style>
  .opt { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); font: var(--fw-bold) var(--fs-2) var(--font-text); color: var(--text-strong); }
  .note { margin: 0; font-size: var(--fs-1); color: var(--text-muted); }
</style>
