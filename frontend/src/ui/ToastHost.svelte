<script>
  import { onMount } from 'svelte';
  import { fade, fly } from 'svelte/transition';
  import Toast from './Toast.svelte';
  import { subscribeToast, dismissToast } from './toast.js';
  import { reduced } from './logic.js';
  // Host único (montado no App): mostra o primeiro da fila; some sozinho após t.ms (0 = só ao dispensar).
  let cur = $state(null);
  onMount(() => subscribeToast((t) => (cur = t)));
  $effect(() => {
    const t = cur;
    if (!t?.ms) return;
    const h = setTimeout(() => dismissToast(t.id), t.ms);
    return () => clearTimeout(h);
  });
  const act = (t) => { t.onaction?.(); dismissToast(t.id); };
</script>

<!-- each com chave = {#key cur.id} que também anima a saída quando a fila esvazia, e o toast que sai guarda o próprio t. -->
{#each cur ? [cur] : [] as t (t.id)}
  <div class="host" in:fly={{ y: 16, duration: reduced() ? 0 : 200 }} out:fade={{ duration: reduced() ? 0 : 150 }}><Toast msg={t.msg} tone={t.tone} actionLabel={t.actionLabel} onaction={() => act(t)} ondismiss={() => dismissToast(t.id)} /></div>
{/each}

<style>
  .host { position: fixed; left: var(--space-4); right: var(--space-4); bottom: calc(var(--tabbar-h) + var(--btn-h) + var(--space-6) + env(safe-area-inset-bottom)); max-width: 28rem; margin: 0 auto; z-index: var(--z-toast); }
</style>
