<script>
  import { onMount } from 'svelte';
  import { fade, fly } from 'svelte/transition';
  import { dialog } from '../lib/a11y.js';
  import { reduced, sheetCloses, sheetOffset } from './logic.js';
  // Montar condicionalmente: {#if open}<Sheet title onclose>…</Sheet>{/if}. center = Dialog (centrado).
  // Foco preso, Escape, devolução de foco: lib/a11y.js. Scroll da página travado enquanto aberto (contador: sheets empilhados).
  let { title, onclose, center = false, children } = $props();
  const id = $props.id();
  // |global: quem monta é o {#if} do pai, então a transição local não rodaria.
  const ms = (n) => (reduced() ? 0 : n);
  onMount(() => {
    const n = (globalThis.__mfScrollLocks ?? 0) + 1;
    globalThis.__mfScrollLocks = n;
    document.body.style.overflow = 'hidden';
    return () => { if (!(globalThis.__mfScrollLocks = globalThis.__mfScrollLocks - 1)) document.body.style.overflow = ''; };
  });
  // Puxar para baixo fecha (só toque/caneta; mouse usa Esc/scrim/Cancelar). Começa na alça/título, ou em qualquer ponto com o
  // conteúdo no topo; nunca num campo ou com texto selecionado. Ao fechar arrastando, o out:fly sai do ponto onde o dedo soltou.
  let panel = $state(), dy = $state(0), dragging = $state(false), outY = $state(0);
  let g = null, dragged = false;
  function down(e) {
    dragged = false;
    if (center || e.pointerType === 'mouse' || !e.isPrimary) return;
    if (e.target.closest('input, select, textarea, [contenteditable], [data-popup]') || getSelection()?.toString()) return;
    if (panel.scrollTop > 0 && !e.target.closest('.grab, h2')) return;
    g = { y: e.clientY, x: e.clientX, ly: e.clientY, lt: e.timeStamp, v: 0 };
  }
  function move(e) {
    if (!g) return;
    const d = e.clientY - g.y;
    if (!dragging) {
      if (Math.abs(e.clientX - g.x) > Math.abs(d) || d < 0) return void (g = null);
      if (d < 8) return;
      dragging = true;
    }
    g.v = (e.clientY - g.ly) / Math.max(1, e.timeStamp - g.lt);
    g.ly = e.clientY; g.lt = e.timeStamp;
    dy = sheetOffset(d - 8);
  }
  function up(e) {
    const was = dragging, v = g?.v ?? 0;
    g = null; dragging = false;
    if (!(dragged = was)) return;
    if (e.type === 'pointerup' && sheetCloses(dy, v, panel.offsetHeight)) { outY = panel.offsetHeight - dy; onclose(); }
    else dy = 0;
  }
  const touch = (e) => (g || dragging) && e.touches[0]?.clientY > g?.y && e.cancelable && e.preventDefault();
  $effect(() => {
    panel?.addEventListener('touchmove', touch, { passive: false });
    return () => panel?.removeEventListener('touchmove', touch);
  });
</script>

<div class="scrim" class:center role="presentation" style:--p={dy > 0 && panel ? Math.min(1, dy / panel.offsetHeight) : 0} transition:fade|global={{ duration: ms(200) }} onclick={(e) => e.target === e.currentTarget && onclose()}>
  <div class="panel" class:center role="dialog" aria-modal="true" aria-labelledby="{id}-t" use:dialog={onclose} bind:this={panel} class:dragging style:transform={dy ? `translateY(${dy}px)` : undefined}
    onpointerdown={down} onpointermove={move} onpointerup={up} onpointercancel={up} onclickcapture={(e) => dragged && (e.preventDefault(), e.stopPropagation())}
    in:fly|global={{ y: center ? 8 : 24, duration: ms(300) }} out:fly|global={{ y: center ? 8 : outY || 24, duration: ms(200) }}>
    {#if !center}<span class="grab" aria-hidden="true"></span>{/if}
    <h2 id="{id}-t">{title}</h2>
    {@render children?.()}
  </div>
</div>

<style>
  .scrim { position: fixed; inset: 0; background: var(--surface-overlay); z-index: var(--z-sheet); display: flex; flex-direction: column; justify-content: flex-end; }
  .scrim.center { justify-content: center; padding: var(--space-5); z-index: var(--z-dialog); }
  .panel { width: 100%; max-width: 42rem; margin: 0 auto; max-height: 92dvh; overflow-y: auto; background: var(--surface-raised); color: var(--text-body); display: flex; flex-direction: column; gap: var(--space-3);
    border-radius: var(--sheet-radius) var(--sheet-radius) 0 0; padding: var(--space-2) var(--space-4) calc(var(--space-4) + env(safe-area-inset-bottom)); transition: transform var(--dur-base) var(--ease-out); }
  .panel.dragging { transition: none; }
  /* Safari < 16.2 / Chrome < 111 sem color-mix: o fundo fica fixo durante o arrasto (sem isso ficaria transparente) */
  @supports (background: color-mix(in srgb, red 50%, transparent)) { .scrim { background: color-mix(in srgb, var(--surface-overlay) calc(100% - var(--p) * 100%), transparent); } }
  .panel.center { max-width: 26rem; border-radius: var(--radius-4); padding: var(--space-5) var(--space-4) var(--space-4); box-shadow: var(--shadow-lift); }
  .grab { width: 40px; height: 4px; border-radius: var(--radius-1); background: var(--border-strong); margin: var(--space-1) auto 0; }
  h2 { margin: 0; font: var(--fw-display) var(--fs-4)/var(--lh-tight) var(--font-display); color: var(--text-strong); }
</style>
