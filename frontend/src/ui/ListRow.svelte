<script>
  import CategoryDot from './CategoryDot.svelte';
  import Money from './Money.svelte';
  import Badge from './Badge.svelte';
  import Button from './Button.svelte';
  import Menu from './Menu.svelte';
  import Icon from './Icon.svelte';
  import { scale } from 'svelte/transition';
  import { backOut } from 'svelte/easing';
  import { STATE_META, reduced, clamp, haptic, swipeIntent } from './logic.js';
  // Linha de lançamento: UMA ação principal (actionLabel: "Efetivar"/"Recebi", só se não efetivado) + menu secundário ⋯.
  // state: pending | overdue | paid (ver rowState em logic.js) — sempre ícone + rótulo, nunca só cor.
  // cat: 1..10 (cor + glifo); sem cat = tile neutro. meta: texto curto (conta, recorrência...).
  // Deslizar (só toque/caneta): direita = ação principal, esquerda = ondelete. Atalho visual; botão e menu continuam o caminho acessível.
  let { title, meta = '', cents, kind = 'expense', state: st = 'pending', cat = 0, glyph = 'tag', actionLabel = '', tag = '', onaction, ondelete, menu = [], menuLabel = '' } = $props();
  const s = $derived(STATE_META[st] ?? STATE_META.pending);
  // o selo "salta" uma vez quando o estado muda (não ao montar: transição local); sem salto com movimento reduzido
  const pop = { start: 0.6, easing: backOut, duration: reduced() ? 0 : 240 };

  const canRight = $derived(!!(actionLabel && st !== 'paid' && onaction));
  const canLeft = $derived(!!ondelete);
  let dx = $state(0);
  let drag = $state(false);
  let shown = $state(false);
  let armed = $state('');
  let g = null;
  let swallowUntil = 0;
  function down(e) {
    if (e.pointerType === 'mouse' || !e.isPrimary || !(canRight || canLeft)) return;
    if (e.target.closest('button, a, input, select, textarea') || document.querySelector('[role="dialog"], [role="menu"]')) return;
    g = { x: e.clientX, y: e.clientY, lx: e.clientX, lt: e.timeStamp, vx: 0, w: e.currentTarget.offsetWidth, lock: false };
  }
  function move(e) {
    if (!g) return;
    const mx = e.clientX - g.x;
    if (!g.lock) {
      const r = swipeIntent(mx, e.clientY - g.y, 0, g.w);
      if (r === 'pending') return;
      if (r === 'scroll') { g = null; return; }
      g.lock = drag = shown = true;
      e.currentTarget.setPointerCapture(e.pointerId);
    }
    if (e.timeStamp > g.lt) g.vx = (e.clientX - g.lx) / (e.timeStamp - g.lt);
    g.lx = e.clientX; g.lt = e.timeStamp;
    dx = clamp(mx, canLeft ? -g.w : 0, canRight ? g.w : 0);
    const a = swipeIntent(dx, 0, 0, g.w);
    const now = a === 'right' || a === 'left' ? a : '';
    if (now && now !== armed) haptic(10);
    armed = now;
  }
  // Solta: passou do limiar (ou peteleco) = faz; senão volta com mola. Cancelado (a página rolou) = só volta.
  function up(e, commit = true) {
    if (!g) return;
    const { lock, w, vx, lt } = g;
    g = null; drag = false; armed = '';
    if (!lock) return;
    swallowUntil = performance.now() + 400;
    const r = commit ? swipeIntent(dx, 0, e.timeStamp - lt > 100 ? 0 : vx, w) : 'none';
    if (!dx) shown = false;
    dx = 0;
    if (r === 'right' && canRight) onaction();
    else if (r === 'left' && canLeft) ondelete();
  }
  // O clique sintético que vem depois de um deslize não pode acionar nada.
  function noClick(e) { if (performance.now() < swallowUntil) { e.stopPropagation(); e.preventDefault(); } }
</script>

<div class="ui-row {st}" class:shown role="listitem" onpointerdown={down} onpointermove={move} onpointerup={up} onpointercancel={(e) => up(e, false)} onclickcapture={noClick}>
  {#if shown}
    <div class="bg" class:ok={dx > 0} class:armed aria-hidden="true">
      {#if dx > 0}<span><Icon name="check" />{actionLabel}</span>{:else}<span><Icon name="trash" />Excluir</span>{/if}
    </div>
  {/if}
  <div class="fg" class:drag style:transform={dx ? `translateX(${dx}px)` : undefined} ontransitionend={(e) => { if (e.target === e.currentTarget && !dx && !drag) shown = false; }}>
  <CategoryDot n={cat} {glyph} />
  <div class="main">
    <div class="t">{title}</div>
    {#if meta}<div class="m">{meta}</div>{/if}
  </div>
  <Money {cents} {kind} />
  <div class="act">
    <span class="tags">{#key st}<span class="pop" in:scale={pop}><Badge tone={s.tone} icon={s.icon}>{s.label}</Badge></span>{/key}{#if tag}<Badge tone="brand">{tag}</Badge>{/if}</span>
    <div class="grp">
      {#if actionLabel && st !== 'paid'}<Button size="sm" onclick={onaction} aria-label="{actionLabel}: {title}">{actionLabel}</Button>{/if}
      {#if menu.length}<Menu label={menuLabel || `Mais ações: ${title}`} items={menu} />{/if}
    </div>
  </div>
  </div>
</div>

<style>
  .ui-row { position: relative; touch-action: pan-y; }
  .shown { overflow: hidden; }
  .fg { position: relative; background: var(--surface-raised); border-radius: inherit; transition: transform var(--dur-base) var(--ease-out); display: grid; grid-template-columns: var(--row-icon) 1fr auto; gap: 0 var(--row-gap); align-items: center; padding: var(--row-pad); min-height: calc(var(--tap) + var(--space-3)); }
  .act { grid-column: 1 / 4; display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); min-width: 0; }
  .tags { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1); }
  .pop { display: inline-flex; }
  .grp { display: flex; align-items: center; gap: var(--space-1); }
  .main { min-width: 0; }
  .t { font-weight: var(--fw-bold); color: var(--text-strong); line-height: var(--lh-tight); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .m { margin-top: var(--space-1); font-size: var(--fs-1); font-weight: var(--fw-bold); color: var(--text-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .fg.drag { transition: none; }
  .overdue .fg { background: var(--color-overdue-soft); }
  .bg { position: absolute; inset: 0; display: flex; align-items: center; justify-content: flex-end; padding: 0 var(--space-5); background: var(--color-expense-soft); color: var(--color-expense); font: var(--fw-bold) var(--fs-2) var(--font-text); }
  .bg.ok { justify-content: flex-start; background: var(--color-settled-soft); color: var(--color-settled); }
  .bg span { display: flex; align-items: center; gap: var(--space-2); opacity: 0.6; transition: transform var(--dur-fast) var(--ease-out); }
  .bg.armed span { opacity: 1; transform: scale(1.12); }
  .paid .t { color: var(--text-muted); }
  .paid :global(.ui-dot) { opacity: 0.62; }
</style>
