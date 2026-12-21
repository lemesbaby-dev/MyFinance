<script>
  import { fly } from 'svelte/transition';
  import IconButton from './IconButton.svelte';
  import { reduced } from './logic.js';
  // label: "Outubro de 2026" (formatação fica com quem usa). ←/→ no grupo também navegam. dir (-1/1) = lado de onde o rótulo entra.
  let { label, dir = 1, onprev, onnext, prevLabel = 'Mês anterior', nextLabel = 'Próximo mês' } = $props();
  function key(e) {
    if (e.key === 'ArrowLeft') { e.preventDefault(); onprev?.(); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); onnext?.(); }
  }
</script>

<div class="ui-month" role="group" aria-label="Mês" tabindex="-1" onkeydown={key}>
  <IconButton icon="left" label={prevLabel} tone="soft" onclick={onprev} />
  <span class="n" aria-live="polite">{#key label}<span class="l" in:fly={{ x: dir * 24, duration: reduced() ? 0 : 200 }}>{label}</span>{/key}</span>
  <IconButton icon="right" label={nextLabel} tone="soft" onclick={onnext} />
</div>

<style>
  .ui-month { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); }
  .l { display: block; }
  .n { font: var(--fw-display) var(--fs-4)/var(--lh-tight) var(--font-display); color: var(--text-strong); text-align: center; overflow: hidden; }
</style>
