<script>
  import { app, dismissRejected, keepMine } from './lib/app.svelte.js';
  import { sync } from './lib/sync.js';
  import { api } from './lib/api.js';
  import { toCSV } from './lib/csv.js';
  import { diffs, closing } from './lib/conflict.js';
  import { getTheme, getCvd, setTheme, setCvd } from './lib/theme.js';
  import Card from './ui/Card.svelte';
  import Segmented from './ui/Segmented.svelte';
  import Switch from './ui/Switch.svelte';
  import Button from './ui/Button.svelte';
  import Badge from './ui/Badge.svelte';
  import Banner from './ui/Banner.svelte';
  import TextInput from './ui/TextInput.svelte';
  import { confirmDialog } from './ui/confirm.js';

  import { onMount } from 'svelte';

  let { onlogout, ondelete, onreset } = $props();
  let theme = $state(getTheme());
  let cvd = $state(getCvd());
  const THEMES = [['system', 'Sistema'], ['light', 'Claro'], ['dark', 'Escuro']];
  let busy = $state(false);
  let canPrompt = $state(!!window.__installPrompt);
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent);

  onMount(() => {
    const on = () => (canPrompt = !!window.__installPrompt);
    window.addEventListener('installable', on);
    return () => window.removeEventListener('installable', on);
  });

  async function install() {
    const e = window.__installPrompt;
    window.__installPrompt = null;
    canPrompt = false;
    await e?.prompt();
  }

  const NAMES = { account: 'Conta', category: 'Categoria', recurrence: 'Recorrência', transaction: 'Lançamento' };
  const current = (r) => app[{ account: 'accounts', category: 'categories', recurrence: 'recurrences', transaction: 'transactions' }[r.kind]].find((x) => x.id === r.id);
  const describe = (r) => {
    const doc = current(r);
    const name = doc?.name ?? doc?.description ?? r.label; // excluído em outro aparelho: o rótulo foi guardado com o recusado
    return `${NAMES[r.kind]}${name ? ` "${name}"` : ''}`;
  };
  // Conflito (issue #26): o que muda entre a versão deste aparelho e a que ficou valendo, com os valores (lib/conflict.js).
  const nameOf = (kind, id) => app[kind === 'account' ? 'accounts' : 'categories'].find((x) => x.id === id)?.name;
  const cap = (s) => s[0].toUpperCase() + s.slice(1);
  const lines = (r) => diffs(r.data, current(r), nameOf).map((d) => (d.mine === undefined ? `${cap(d.label)}.` : `${cap(d.label)}: a sua ${d.mine} · a de lá ${d.theirs}`));
  // Repetição: a mudança gravou outros itens junto (`partial`) e/ou a versão daqui a encerrava (ver dismissRejected).
  const half = (r) => {
    const cur = r.kind === 'recurrence' && r.data && current(r);
    const ends = cur && closing(r.data, cur);
    if (r.partial) return `A mudança ficou pela metade: os lançamentos que já existiam mudaram, mas a repetição não. "Usar a minha" termina a mudança. "Deixar como está" ${ends ? 'mantém os dados de lá e aplica só o fim que você escolheu, para a repetição não gerar lançamentos em dobro' : 'mantém a repetição como ficou lá: os próximos lançamentos nascem com os dados de lá'}.`;
    return ends ? '"Deixar como está" mantém os dados de lá e aplica só o fim que você escolheu para a repetição.' : '';
  };
  const conflicts = $derived(app.rejected.filter((r) => r.conflict).length);

  // Exportar e excluir a conta (LGPD): o servidor é a fonte; precisa de rede.
  let dataError = $state('');
  let deleting = $state(false);
  let confirmEmail = $state('');
  let dataBusy = $state(false);

  function download(text, type, name) {
    const url = URL.createObjectURL(new Blob([text], { type }));
    const a = Object.assign(document.createElement('a'), { href: url, download: name });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  // Gerado no aparelho a partir da cópia local: funciona offline. Recusados pelo servidor ficam de fora, como nos saldos.
  const exportCSV = () => download(toCSV(app.transactions.filter((t) => !app.rejectedIds.has(t.id)), app.accounts, app.categories), 'text/csv;charset=utf-8', 'financas-lancamentos.csv');

  async function exportData() {
    dataBusy = true; dataError = '';
    try {
      download(JSON.stringify(await api.exportData(), null, 2), 'application/json', 'financas-export.json');
    } catch (e) { dataError = e.message; } finally { dataBusy = false; }
  }

  async function resetData() {
    if (!(await confirmDialog({ title: 'Começar do zero?', message: 'Apaga todas as suas contas, categorias, recorrências e lançamentos, neste aparelho e no servidor, e não tem volta. Sua conta de acesso continua. Outro aparelho com alterações ainda não enviadas pode recriar parte dos dados quando voltar a ficar online: sincronize os demais antes. Se quiser guardar uma cópia, exporte seus dados antes.', danger: true, confirmLabel: 'Apagar tudo' }))) return;
    dataBusy = true; dataError = '';
    try { await onreset(); } catch (err) { dataError = err.message; } finally { dataBusy = false; }
  }

  async function removeAccount(e) {
    e.preventDefault();
    dataBusy = true; dataError = '';
    try { await ondelete(confirmEmail.trim()); } catch (err) { dataError = err.message; } finally { dataBusy = false; }
  }

  async function now() {
    busy = true;
    try { await sync(); } finally { busy = false; }
  }
</script>

<section class="sec">
  <h2>Aparência</h2>
  <Card>
    <div class="stack">
      <Segmented label="Tema" options={THEMES} bind:value={theme} onchange={setTheme} />
      <div class="opt">
        <div class="grow"><strong id="cvd-l">Cores para daltonismo</strong><span class="muted small">Usa uma paleta separável por luminância e matiz azul-laranja</span></div>
        <Switch bind:checked={cvd} labelledby="cvd-l" onchange={setCvd} />
      </div>
    </div>
  </Card>
</section>

<section class="sec">
  <h2>Cartão de crédito <Badge tone="brand">Em breve</Badge></h2>
  <p class="muted">Fatura com fechamento e vencimento, e compras entrando na fatura do ciclo. Por enquanto, lance compras parceladas na aba Mês.</p>
</section>

{#if !standalone && (canPrompt || ios)}
  <section class="sec">
    <h2>Instalar o app</h2>
    {#if canPrompt}
      <p class="muted">Instale na tela inicial para abrir como um app, mesmo sem internet.</p>
      <div><Button onclick={install}>Instalar</Button></div>
    {:else}
      <p class="muted">No Safari: toque em Compartilhar e escolha <strong>Adicionar à Tela de Início</strong>. Instalado, o iPhone não apaga seus dados locais por falta de uso.</p>
    {/if}
  </section>
{/if}

<section class="sec">
  <h2>Sincronização</h2>
  {#if !app.status.online || app.status.offline}<Banner icon="cloud-off">Offline. Tudo continua funcionando; envio quando a rede voltar.</Banner>
  {:else if app.status.syncing}<Banner icon="refresh">Sincronizando…</Banner>
  {:else if app.status.pending}<Banner tone="warn" icon="clock">{app.status.pending} alteração(ões) por enviar</Banner>
  {:else}<Banner icon="check">Tudo sincronizado</Banner>{/if}
  {#if app.status.error}<Banner tone="danger" icon="alert">{app.status.error}</Banner>{/if}
  {#if app.persisted === false}<p class="muted small">O navegador pode apagar os dados locais se faltar espaço. Instale o app e mantenha a sincronização em dia.</p>{/if}
  <div><Button variant="secondary" onclick={now} loading={busy}>Sincronizar agora</Button></div>
</section>

{#if conflicts}
  <section class="sec">
    <h2>Mudou em outro aparelho ({conflicts})</h2>
    <p class="muted small">Estes itens mudaram em outro aparelho antes de a sua alteração chegar. Nada se perdeu: eles seguem valendo, e contam nos saldos, como ficaram lá. A sua versão está guardada aqui até você escolher.</p>
    <p class="muted small">"Usar a minha" troca o item inteiro pela sua versão, inclusive o que foi mudado lá. "Deixar como está" descarta a sua.</p>
    <Card pad={false}>
      <ul>
        {#each app.rejected as r, i (i)}
          {#if r.conflict}
            <li>
              <div class="grow">
                <strong>{describe(r)}</strong><span class="muted small">{r.error}</span>
                {#each lines(r) as line (line)}<span class="small">{line}</span>{/each}
                {#if half(r)}<span class="muted small">{half(r)}</span>{/if}
              </div>
              <div class="acts">
                <Button variant="secondary" size="sm" onclick={() => keepMine(i)}>{r.action === 'delete' ? 'Excluir' : 'Usar a minha'}</Button>
                <Button variant="secondary" size="sm" onclick={() => dismissRejected(i)}>Deixar como está</Button>
              </div>
            </li>
          {/if}
        {/each}
      </ul>
    </Card>
  </section>
{/if}

{#if app.rejected.length > conflicts}
  <section class="sec">
    <h2>Recusados pelo servidor ({app.rejected.length - conflicts})</h2>
    <p class="muted small">Estas alterações não foram aceitas e não entram nos saldos. Descarte para voltar ao que o servidor tem, ou edite o item e salve de novo.</p>
    <Card pad={false}>
      <ul>
        {#each app.rejected as r, i (i)}
          {#if !r.conflict}
            <li>
              <div class="grow"><strong>{describe(r)}</strong><span class="muted small">{r.error}</span></div>
              <Button variant="secondary" size="sm" onclick={() => dismissRejected(i)}>Descartar</Button>
            </li>
          {/if}
        {/each}
      </ul>
    </Card>
  </section>
{/if}

<section class="sec">
  <h2>Conta</h2>
  <p class="muted">{app.user?.email ?? ''}</p>
  <div><Button variant="secondary" onclick={onlogout}>Sair</Button></div>
</section>

<section class="sec">
  <h2>Seus dados</h2>
  <p class="muted small">Baixe seus lançamentos em planilha (CSV), mesmo sem internet. Para baixar uma cópia de tudo que está no servidor, recomeçar com a conta vazia ou apagar sua conta de vez, precisa de internet.</p>
  <div><Button variant="secondary" onclick={exportCSV}>Exportar lançamentos (CSV)</Button></div>
  <div><Button variant="secondary" onclick={exportData} disabled={dataBusy}>Exportar meus dados</Button></div>
  <div><Button variant="danger" onclick={resetData} disabled={dataBusy}>Começar do zero</Button></div>
  {#if !deleting}
    <div><Button variant="danger" onclick={() => (deleting = true)}>Excluir minha conta</Button></div>
  {:else}
    <form onsubmit={removeAccount}>
      <p class="muted small">Isto apaga sua conta e todos os seus dados, neste aparelho e no servidor, e não tem volta. Para confirmar, digite seu e-mail ({app.user?.email}).</p>
      <TextInput label="E-mail" type="email" bind:value={confirmEmail} autocomplete="off" />
      <div class="actions">
        <Button variant="secondary" onclick={() => { deleting = false; confirmEmail = ''; }}>Cancelar</Button>
        <Button variant="danger" type="submit" disabled={dataBusy || confirmEmail.trim().toLowerCase() !== (app.user?.email ?? '').toLowerCase()}>Excluir para sempre</Button>
      </div>
    </form>
  {/if}
  {#if dataError}<Banner tone="danger" icon="alert">{dataError}</Banner>{/if}
</section>

<style>
  .sec { display: flex; flex-direction: column; gap: var(--space-3); }
  .sec p { margin: 0; }
  .stack { display: flex; flex-direction: column; gap: var(--space-4); }
  .opt { display: flex; align-items: center; gap: var(--space-3); }
  .grow { flex: 1; display: grid; gap: var(--space-1); min-width: 0; }
  ul { list-style: none; margin: 0; padding: 0; }
  li { display: flex; align-items: center; gap: var(--space-3); padding: var(--row-pad); }
  li + li { border-top: var(--bw-1) solid var(--border-subtle); }
  .acts { display: grid; gap: var(--space-2); }
  form { display: flex; flex-direction: column; gap: var(--space-3); }
  .actions { display: grid; grid-template-columns: 1fr 1fr; gap: var(--space-2); }
</style>
