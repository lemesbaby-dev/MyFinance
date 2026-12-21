<script>
  import { onMount, tick } from 'svelte';
  import { api, hasSession, clearSession, setUnauthorizedHandler } from './lib/api.js';
  import * as db from './lib/db.js';
  import * as session from './lib/session.js';
  import { sync } from './lib/sync.js';
  import { app, init, idle, clearApp, reload } from './lib/app.svelte.js';
  import Login from './Login.svelte';
  import FirstRun from './FirstRun.svelte';
  import Month from './Month.svelte';
  import Accounts from './Accounts.svelte';
  import Categories from './Categories.svelte';
  import More from './More.svelte';
  import ConfirmHost from './ui/ConfirmHost.svelte';
  import ToastHost from './ui/ToastHost.svelte';
  import { confirmDialog } from './ui/confirm.js';
  import { toast } from './ui/toast.js';
  import Header from './ui/Header.svelte';
  import TabBar from './ui/TabBar.svelte';
  import Banner from './ui/Banner.svelte';
  import Button from './ui/Button.svelte';
  import Skeleton from './ui/Skeleton.svelte';
  import EmptyState from './ui/EmptyState.svelte';
  import { reduced } from './ui/logic.js';

  const TABS = [['month', 'Mês', 'home'], ['accounts', 'Contas', 'wallet'], ['categories', 'Categorias', 'tag'], ['more', 'Mais', 'sliders']];

  let needLogin = $state(!hasSession());
  let tab = $state('month');
  let error = $state('');
  let blocked = $state(false); // sobraram alterações não enviadas de outra conta neste aparelho
  let forceFirst = $state(false);
  // Fila de envio só vira aviso se demorar: o envio normal (1,5 s + rede) não pisca o banner.
  let slowSync = $state(false);
  $effect(() => {
    if (!app.status.pending) { slowSync = false; return; }
    const t = setTimeout(() => (slowSync = true), 8000);
    return () => clearTimeout(t);
  });
  const pend = $derived(slowSync ? app.status.pending : 0);
  const syncDot = $derived(!app.status.online || app.status.offline ? 'offline' : app.status.error ? 'error' : app.status.syncing || app.status.pending ? 'syncing' : 'ok');
  // "Tudo sincronizado": uma vez, quando a fila de quem esteve offline zera já online.
  let wasOffline = false, lastPending = 0;
  $effect(() => {
    const { pending, online, offline } = app.status;
    if (!online || offline) wasOffline = true;
    else if (!pending) {
      if (wasOffline && lastPending) toast('Tudo sincronizado', { tone: 'ok' });
      wasOffline = false;
    }
    lastPending = pending;
  });
  let Design = $state(null); // /design: só em dev; o import dinâmico some do build de produção (DEV vira false)
  if (import.meta.env.DEV && location.hash === '#/design') import('./Design.svelte').then((m) => (Design = m.default));

  // Com itens recusados pendentes o app abre normal: o aviso fica na aba Mais e não pode ser escondido pelos "primeiros passos".
  const showFirstRun = $derived(app.ready && app.accounts.length === 0 && app.rejected.length === 0 && (app.synced || forceFirst));
  // Recusado (não entra nos saldos) e "mudou em outro aparelho" (entra, e espera uma escolha) são avisos diferentes.
  const refused = $derived(app.status.rejected - (app.status.conflicts ?? 0));
  const notice = $derived([refused && `${refused} recusado(s) pelo servidor`, app.status.conflicts && `${app.status.conflicts === 1 ? '1 item mudou' : `${app.status.conflicts} itens mudaram`} em outro aparelho: escolha em Mais`].filter(Boolean).join(' · '));
  const tabbed = $derived(TABS.map(([k, t, i]) => (k === 'more' && (app.status.pending || app.status.rejected) ? [k, t, i, refused ? 'alterações recusadas pelo servidor' : app.status.rejected ? 'itens que mudaram em outro aparelho' : 'alterações por enviar'] : [k, t, i])));
  const waitingData = $derived(app.ready && app.accounts.length === 0 && !app.synced && !forceFirst);

  async function boot(user) {
    error = '';
    try {
      if (!user) {
        // Offline: o usuário vem da cópia local; token e cópia precisam ser da mesma conta (session.js).
        const r = await session.resume();
        if (r.state === 'blocked') { blocked = true; return; }
        user = r.user;
      }
      await init(user);
    } catch (e) {
      if (e.message === 'PENDING_OTHER_USER') blocked = true;
      else error = e.message;
    }
  }

  async function discardAndContinue() {
    if (!(await confirmDialog({ title: 'Descartar alterações?', message: 'As alterações não enviadas da outra conta serão perdidas. Continuar?', danger: true, confirmLabel: 'Descartar' }))) return;
    try {
      const user = await session.discardAndContinue();
      blocked = false;
      await boot(user);
    } catch (e) { error = e.message; }
  }

  function otherAccount() {
    session.abandon();
    blocked = false;
    needLogin = true;
  }

  async function startFresh() {
    if (await confirmDialog({ title: 'Começar do zero?', message: 'Se você já usa o app em outro aparelho, começar do zero pode duplicar contas e categorias quando os dados chegarem. Começar do zero mesmo assim?', confirmLabel: 'Começar do zero' })) forceFirst = true;
  }

  async function logout() {
    await sync().catch(() => {});
    const n = await db.unsent(); // na fila ou recusadas: as duas se perderiam num wipe
    if (n > 0 && !(await confirmDialog({ title: 'Sair mesmo assim?', message: `${n} alteração(ões) ainda não foram enviadas ou foram recusadas pelo servidor. Elas ficam guardadas neste aparelho até você entrar de novo com esta mesma conta. Sair mesmo assim?`, danger: true, confirmLabel: 'Sair' }))) return;
    try { await api.logout(); } catch { /* sem rede: encerra só localmente */ }
    clearSession();
    app.ready = false;
    forceFirst = false;
    await idle(); // extend/reload em andamento não podem regravar depois do wipe
    if (n === 0) await db.wipe(); // aparelho compartilhado: não deixa dados para trás
    clearApp();
    needLogin = true;
  }

  async function resetData() {
    const r = await sync(); // a fila precisa chegar ao servidor antes: o que ficar para trás seria recriado depois do reset
    if (!r.ok) throw new Error(r.offline ? 'Sem conexão com o servidor.' : `Não deu para sincronizar antes de apagar: ${r.error}`);
    await api.resetData();
    await db.resetLocal(); // logo em seguida (e sobe a geração): nenhum sync em andamento grava ou envia o que sobrou
    await idle();
    forceFirst = false;
    await reload();
    sync().catch(() => {});
  }

  async function deleteAccount(email) {
    await api.deleteAccount(email); // o servidor confere o e-mail; erro volta para o formulário
    clearSession();
    app.ready = false;
    forceFirst = false;
    await idle();
    await db.wipe(); // a conta não existe mais: nada para guardar
    clearApp();
    needLogin = true;
  }

  // Troca de aba: cross-fade curto (app.css); cabeçalho e tab bar ficam parados (view-transition-name). Sem suporte ou com movimento reduzido, troca direto.
  function go(k) {
    if (k === tab) return;
    if (!document.startViewTransition || reduced()) { tab = k; return; }
    document.startViewTransition(() => { tab = k; return tick(); });
  }

  setUnauthorizedHandler(() => { needLogin = true; app.ready = false; }); // sessão vencida/revogada; dados locais ficam

  onMount(() => { if (!needLogin) boot(); });
</script>

{#if Design}
  <Design />
{:else if needLogin}
  <Login onlogin={(u, state) => { needLogin = false; if (state === 'blocked') blocked = true; else boot(u); }} />
{:else if blocked}
  <main class="center">
    <Header title="Alterações pendentes de outra conta" />
    <p class="muted">Este aparelho guarda alterações não enviadas de outra conta Google. Entre com ela para enviá-las, ou descarte-as.</p>
    <Button variant="danger" block onclick={discardAndContinue}>Descartar e continuar</Button>
    {#if error}<Banner tone="danger" icon="alert">{error}</Banner>{/if}
    <Button variant="secondary" block onclick={otherAccount}>Entrar com outra conta</Button>
  </main>
{:else if !app.ready}
  <main class="center">
    {#if error}<EmptyState icon="alert" tone="danger" role="alert" title="Não deu certo" text={error} actionLabel="Tentar de novo" onaction={() => boot()} />
    {:else}<Skeleton kind="row" count={3} />{/if}
  </main>
{:else if showFirstRun}
  <FirstRun />
{:else}
  <div class="shell">
    <main>
      {#if !app.status.online || app.status.offline || pend || app.status.rejected || app.status.error}
        <Banner tone={app.status.rejected || (app.status.error && app.status.online && !app.status.offline) ? 'warn' : 'info'} icon={!app.status.online || app.status.offline ? 'cloud-off' : app.status.error ? 'alert' : 'refresh'}>
          {#if !app.status.online || app.status.offline}Offline — suas alterações ficam guardadas neste aparelho{:else if app.status.error}Não foi possível sincronizar: {app.status.error}{:else if pend}Enviando alterações…{/if}
          {#if pend} · {pend} por enviar{/if}
          {#if app.status.rejected}{#if !app.status.online || app.status.offline || app.status.error || pend} · {/if}<strong>{notice}</strong>{#if !app.status.conflicts} (veja em Mais){/if}{/if}
        </Banner>
      {/if}
      <div class="head"><Header title={TABS.find(([k]) => k === tab)[1]} sync={syncDot} /></div>
      {#if waitingData}
        <Skeleton kind="row" count={2} />
        <p class="muted wait">Buscando seus dados… <Button variant="ghost" size="sm" onclick={startFresh}>Começar do zero</Button></p>
      {/if}
      {#if tab === 'month'}<Month />
      {:else if tab === 'accounts'}<Accounts />
      {:else if tab === 'categories'}<Categories />
      {:else}<More onlogout={logout} ondelete={deleteAccount} onreset={resetData} />{/if}
    </main>
    <div class="tabs"><TabBar label="Seções" tabs={tabbed} value={tab} onselect={go} /></div>
  </div>
{/if}
<ConfirmHost />
<ToastHost />

<style>
  .shell main { max-width: 42rem; margin: 0 auto; padding: var(--space-4) var(--space-4) calc(var(--tabbar-h) + var(--space-16)); display: flex; flex-direction: column; gap: var(--space-4); }
  .center { max-width: 26rem; margin: 0 auto; padding: var(--space-12) var(--space-4); display: flex; flex-direction: column; gap: var(--space-3); }
  .center p, .wait { margin: 0; }
  .tabs { position: fixed; left: var(--tabbar-gap); right: var(--tabbar-gap); bottom: calc(var(--tabbar-gap) + env(safe-area-inset-bottom)); max-width: 30rem; margin: 0 auto; z-index: var(--z-tabbar); view-transition-name: tabbar; }
  .head { view-transition-name: header; }
</style>
