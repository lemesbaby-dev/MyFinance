<script>
  import { flip } from 'svelte/animate';
  import { slide } from 'svelte/transition';
  import { app, saveAccount, deleteAccount } from './lib/app.svelte.js';
  import { balances, monthEnd, monthOf, todayISO } from './lib/finance.js';
  import AdjustSheet from './AdjustSheet.svelte';
  import MoneyInput from './ui/MoneyInput.svelte';
  import FormSheet from './ui/FormSheet.svelte';
  import Money from './ui/Money.svelte';
  import Badge from './ui/Badge.svelte';
  import Button from './ui/Button.svelte';
  import IconButton from './ui/IconButton.svelte';
  import EmptyState from './ui/EmptyState.svelte';
  import TextInput from './ui/TextInput.svelte';
  import Select from './ui/Select.svelte';
  import Switch from './ui/Switch.svelte';
  import Icon from './ui/Icon.svelte';
  import { confirmDialog } from './ui/confirm.js';
  import { catMap, catOf, reduced } from './ui/logic.js';

  const TYPES = { checking: 'Conta corrente', cash: 'Dinheiro', savings: 'Poupança', investment: 'Investimento' };

  let today = $state(todayISO()); // renova ao voltar para o app (virou o dia)
  let busy = $state(false);
  let form = $state(null); // { id?, name, type, balance, archived }
  let error = $state('');
  let errField = $state('');
  const uid = $props.id();
  let showArchived = $state(false);
  let adjusting = $state(null); // conta sendo ajustada

  const bal = $derived(balances(app.accounts, app.transactions, monthEnd(monthOf(today)), app.rejectedIds));
  const by = $derived(Object.fromEntries(bal.all.map((a) => [a.id, a])));
  const list = $derived(app.accounts.filter((a) => showArchived || !a.archived).sort((a, b) => a.name.localeCompare(b.name, 'pt-BR')));
  const archivedCount = $derived(app.accounts.filter((a) => a.archived).length);
  const color = $derived(catMap(app.accounts.map((a) => a.id)));
  const motion = () => ({ duration: reduced() ? 0 : 200 });

  const TYPE_OPTS = Object.entries(TYPES);
  const open = (a) => {
    error = ''; errField = '';
    form = a
      ? { id: a.id, name: a.name, type: a.type, balance: a.initial_balance_cents, archived: a.archived }
      : { name: '', type: 'checking', balance: 0, archived: false };
  };

  async function submit(e) {
    e.preventDefault();
    error = ''; errField = '';
    if (!form.name.trim()) { error = 'Informe o nome da conta.'; errField = 'name'; return; }
    busy = true;
    try {
      await saveAccount(form.id ?? null, { name: form.name, type: form.type, initial_balance_cents: form.balance, archived: form.archived });
      form = null;
    } catch (err) { error = err.message; } finally { busy = false; }
  }

  async function remove() {
    if (!(await confirmDialog({ title: `Excluir a conta "${form.name}"?`, danger: true, confirmLabel: 'Excluir' }))) return;
    busy = true;
    try { await deleteAccount(form.id); form = null; } catch (err) { error = err.message; } finally { busy = false; }
  }

  async function adjustFromForm() {
    const a = app.accounts.find((x) => x.id === form.id);
    const dirty = a.name !== form.name || a.type !== form.type || a.initial_balance_cents !== form.balance;
    if (dirty && !(await confirmDialog({ title: 'Descartar as alterações da conta?', confirmLabel: 'Descartar' }))) return;
    adjusting = a; form = null;
  }

  const refreshToday = () => (today = todayISO());
</script>

<svelte:window onfocus={refreshToday} />
<svelte:document onvisibilitychange={refreshToday} />

<section class="sec">
  <h2>Contas</h2>
  {#if list.length}
    <ul class="cards">
      {#each list as a (a.id)}
        <li class="card" class:arch={a.archived} style:--c="var(--cat-{catOf(a.id, color)})" animate:flip={motion()} transition:slide={motion()}>
          <div class="top">
            <span class="type"><Icon name="bank" size="sm" />{TYPES[a.type]}</span>
            <IconButton icon="edit" label="Editar {a.name}" onclick={() => open(a)} />
          </div>
          <div class="t">{a.name}{#if a.archived} <Badge>arquivada</Badge>{/if}{#if app.rejectedIds.has(a.id)} <Badge tone="overdue" icon="alert">não enviada</Badge>{/if}</div>
          {#if a.archived}
            <Money cents={by[a.id]?.current_cents ?? 0} size="lg" />
          {:else}
            <button type="button" class="bal" aria-label="Ajustar saldo de {a.name}" onclick={() => (adjusting = a)}>
              <Money cents={by[a.id]?.current_cents ?? 0} size="lg" /><Icon name="sliders" size="sm" />
            </button>
          {/if}
          {#if by[a.id]}<div class="m">Previsto no mês: <Money cents={by[a.id].projected_cents} /></div>{/if}
        </li>
      {/each}
    </ul>
  {:else}
    <EmptyState icon="bank" title="Nenhuma conta ainda" text="Crie a conta onde seu dinheiro está." />
  {/if}
  <div class="acts">
    {#if archivedCount}<Button variant="ghost" size="sm" onclick={() => (showArchived = !showArchived)}>{showArchived ? 'Ocultar' : 'Mostrar'} arquivadas ({archivedCount})</Button>{/if}
    <Button onclick={() => open(null)}><Icon name="plus" />Nova conta</Button>
  </div>
</section>

{#if adjusting}<AdjustSheet account={adjusting} onclose={() => (adjusting = null)} />{/if}

{#if form}
  <FormSheet title={form.id ? 'Editar conta' : 'Nova conta'} onclose={() => (form = null)} onsubmit={submit} {busy} error={errField ? '' : error} onremove={form.id ? remove : undefined} removeLabel="Excluir conta">
    <TextInput label="Nome" bind:value={form.name} maxlength="200" error={errField === 'name' ? error : ''} />
    <Select label="Tipo" bind:value={form.type} options={TYPE_OPTS} />
    <MoneyInput label="Saldo inicial (R$)" bind:value={form.balance} signed help="Digite só os números; “-” alterna negativo" />
    {#if form.id && !form.archived}
      <Button variant="secondary" block onclick={adjustFromForm}>Ajustar saldo atual</Button>
      <p class="help">Para corrigir o saldo de hoje sem alterar o histórico, use Ajustar saldo.</p>
    {/if}
    {#if form.id}
      <div class="opt"><span id="{uid}-arq">Arquivada (some das listas e dos saldos)</span><Switch bind:checked={form.archived} labelledby="{uid}-arq" /></div>
    {/if}
  </FormSheet>
{/if}

<style>
  .sec { display: flex; flex-direction: column; gap: var(--space-3); }
  /* Cartão: gradiente da cor da conta escurecido com --cat-ink-dark (45% → 25% da cor), texto --cat-ink-light: ≥ 4,9:1 nas duas pontas em todas as paletas (claro, escuro e daltônico), também em cinza (arquivada). */
  .cards { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 18rem), 1fr)); gap: var(--space-3); }
  .card { aspect-ratio: 1.586; container-type: inline-size; display: flex; flex-direction: column; gap: var(--space-1); padding: var(--space-4) var(--space-5); border-radius: var(--card-radius); box-shadow: var(--card-shadow); color: var(--cat-ink-light); background: linear-gradient(135deg, color-mix(in oklab, var(--c) 45%, var(--cat-ink-dark)), color-mix(in oklab, var(--c) 25%, var(--cat-ink-dark))); }
  .arch { filter: grayscale(1); }
  .top { display: flex; justify-content: space-between; align-items: center; margin: calc(-1 * var(--space-2)) calc(-1 * var(--space-3)) 0 0; }
  .type { display: inline-flex; align-items: center; gap: var(--space-1); font: var(--fw-bold) var(--fs-1)/var(--lh-tight) var(--font-text); letter-spacing: 0.06em; text-transform: uppercase; }
  .card :global(.ui-iconbtn), .card :global(.ui-money) { color: inherit; }
  .card :global(.ui-money.lg) { font-size: clamp(var(--fs-4), 11cqw, var(--fs-6)); }
  .card :global(.ui-iconbtn:focus-visible) { outline-color: currentColor; }
  .t { font: var(--fw-bold) var(--fs-3)/var(--lh-tight) var(--font-text); display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1); overflow-wrap: anywhere; }
  .m { font-size: var(--fs-1); font-weight: var(--fw-bold); }
  .bal { margin-top: auto; align-self: flex-start; display: inline-flex; align-items: center; gap: var(--space-2); min-height: var(--tap); padding: 0; background: none; border: 0; border-radius: var(--radius-2); color: inherit; cursor: pointer; }
  .arch > :global(.ui-money) { margin-top: auto; }
  .bal:focus-visible { outline: var(--bw-2) solid currentColor; outline-offset: var(--bw-2); }
  .help { margin: calc(-1 * var(--space-2)) 0 0; font-size: var(--fs-1); color: var(--text-muted); }
  .acts { display: flex; flex-wrap: wrap; gap: var(--space-2); justify-content: space-between; }
  .opt { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); font: var(--fw-bold) var(--fs-2) var(--font-text); color: var(--text-strong); }
</style>
