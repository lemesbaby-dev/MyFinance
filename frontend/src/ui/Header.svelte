<script>
  // Cabeçalho de tela: h1 + linha de apoio opcional (ex.: "Oi, Josias") + ações à direita (snippet).
  // sync: syncing | ok | offline | error -> ponto ao lado do título (forma + texto, não só cor).
  let { title, hello = '', sync = '', children } = $props();
  const SYNC = { syncing: 'Sincronizando', ok: 'Sincronizado', offline: 'Offline', error: 'Erro ao sincronizar' };
</script>

<header class="ui-header">
  <div>{#if hello}<div class="hello">{hello}</div>{/if}<h1>{title}{#if sync}<span class="sync {sync}" role="img" aria-label={SYNC[sync]} title={SYNC[sync]}></span>{/if}</h1></div>
  {#if children}<div class="acts">{@render children()}</div>{/if}
</header>

<style>
  .ui-header { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); min-height: var(--tap); }
  h1 { margin: 0; font: var(--fw-display) var(--fs-5)/var(--lh-tight) var(--font-display); color: var(--text-strong); }
  .hello { font: var(--fw-bold) var(--fs-2)/var(--lh-tight) var(--font-text); color: var(--text-muted); }
  .sync { display: inline-block; width: var(--space-2); height: var(--space-2); margin-left: var(--space-2); vertical-align: middle; border-radius: var(--radius-pill); box-sizing: border-box; background: var(--color-settled); }
  .syncing { background: var(--color-forecast); }
  .offline, .error { background: none; border: var(--bw-2) solid var(--color-pending); }
  .error { border-color: var(--color-overdue); border-radius: var(--bw-1); }
  @media (prefers-reduced-motion: no-preference) { .syncing { animation: pulse 1.2s ease-in-out infinite; } }
  @keyframes pulse { 50% { opacity: 0.3; transform: scale(0.7); } }
  .acts { display: flex; align-items: center; gap: var(--space-1); }
</style>
