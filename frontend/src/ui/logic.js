// Lógica pura dos compostos (testada em ui.test.js): sem DOM, sem Svelte.
/** Movimento reduzido pedido pelo sistema. Transições/Tween em JS ignoram os tokens de CSS: use `reduced() ? 0 : ms`. Sem matchMedia (node) = false. */
export const reduced = () => !!globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

/** Sheet puxado para baixo `dy` px a `v` px/ms, painel de `h` px: fecha passando de 30% da altura ou num peteleco (≥ 80px a ≥ 0,5px/ms). */
export const sheetCloses = (dy, v, h) => dy > h * 0.3 || (dy >= 80 && v >= 0.5);
/** Deslocamento do painel para um arrasto de `d` px: segue o dedo para baixo; para cima só cede um pouco (resistência). */
export const sheetOffset = (d) => (d < 0 ? Math.max(d / 4, -16) : d);

export const clamp = (n, a, b) => Math.min(b, Math.max(a, n));

/** Percentual de `value` sobre `max`, 0..100, 1 casa. Barras de categoria (largura) e participação (rótulo). */
export function pct(value, max) {
  if (!(max > 0) || !(value > 0)) return 0;
  return Math.round(clamp((value / max) * 100, 0, 100) * 10) / 10;
}

/** Índice de cor de categoria 1..10 (--cat-N). Qualquer inteiro cai na paleta; 0/inválido -> 1. */
export const catIndex = (n) => ((((Math.trunc(n) || 1) - 1) % 10) + 10) % 10 + 1;

/** Quanto do caminho "hoje -> previsto" já foi efetivado: done/(done+todo), 0..100. Sem movimento previsto = 0. */
export function trailPct(done, todo) {
  const d = Math.abs(done ?? 0), t = Math.abs(todo ?? 0);
  return pct(d, d + t);
}

/** Estado de uma linha: efetivado, atrasado (vencido e não efetivado) ou pendente. Datas ISO (aaaa-mm-dd) comparam como texto. */
export function rowState({ paid, date, today }) {
  if (paid) return 'paid';
  return date && today && date < today ? 'overdue' : 'pending';
}
// Nunca só cor: todo estado tem ícone + rótulo.
export const STATE_META = {
  paid: { icon: 'check', label: 'Efetivado', tone: 'settled' },
  pending: { icon: 'clock', label: 'Pendente', tone: 'pending' },
  overdue: { icon: 'alert', label: 'Atrasado', tone: 'overdue' },
};

/** Próximo item do menu por tecla (roving focus). */
export function nextIndex(i, key, n) {
  if (!n) return -1;
  if (key === 'ArrowDown') return (i + 1) % n;
  if (key === 'ArrowUp') return (i - 1 + n) % n;
  if (key === 'Home') return 0;
  if (key === 'End') return n - 1;
  return i;
}

/** Abre para cima só se não couber embaixo e couber em cima. rect = {top, bottom} do gatilho. */
export const menuSide = (rect, menuH, vh) => (rect.bottom + menuH > vh && rect.top > menuH ? 'up' : 'down');

/** Agrupa linhas já ordenadas por `date` mantendo a ordem: [{date, items}]. */
export function groupByDate(rows) {
  const out = [];
  for (const r of rows) {
    const g = out[out.length - 1];
    if (g?.date === r.date) g.items.push(r);
    else out.push({ date: r.date, items: [r] });
  }
  return out;
}

/** Mapa id -> cor 1..9 por posição na lista de ids ordenada: até 9 categorias nunca repetem cor (10 fica para "Sem categoria"). O campo `color` do modelo fica intocado. */
export const catMap = (ids) => new Map([...ids].sort().map((id, i) => [id, (i % 9) + 1]));

/** Cor (1..9) de uma categoria pelo mapa de `catMap`; id fora do mapa cai num hash estável. */
export function catOf(id, map) {
  const n = map?.get(id);
  if (n) return n;
  let h = 0;
  for (const c of String(id ?? '')) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return (h % 9) + 1;
}

/** Vibração curta de confirmação. Nada sem suporte (iOS, desktop, node) nem com movimento reduzido. */
export function haptic(pattern) {
  if (typeof navigator === 'undefined' || reduced()) return;
  navigator.vibrate?.(pattern);
}

// Glifo pelo nome da categoria (palavra-chave pt-BR, sem acento). Ordem importa: o primeiro que casa vence ("Contas da casa" = conta).
const CAT_GLYPHS = [
  ['cart', /\b(super)?mercado|\bfeira|\bhortifruti|\bsacolao/],
  ['food', /\brestaurante|\bcomida|\bifood|\balimenta|\blanche|\bpadaria|\bdelivery/],
  ['car', /\bcarro|\btransporte|\buber|\bcombustivel|\bgasolina|\bonibus|\bestacionamento/],
  ['heart', /\bsaude|\bfarmacia|\bmedic|\bremedio|\bhospital|\bdentista/],
  ['book', /\beducacao|\bescola|\bcurso|\bfaculdade|\blivro/],
  ['bolt', /\bluz\b|\bagua\b|\binternet|\bcontas?\b|\benergia|\btelefone|\bcelular/],
  ['home', /\bcasa\b|\baluguel|\bmoradia|\bcondominio/],
  ['ticket', /\blazer|\bcinema|\bviage|\bpasseio|\bstreaming/],
  ['coin', /\bsalario|\brenda\b|\bpro.?labore/],
  ['paw', /\bpets?\b|\bcachorro|\bgato|\bveterinari|\bracao/],
];
/** Nome da categoria -> glifo de icons.js; sem palavra conhecida = undefined (quem chama cai no glifo por tipo). */
export function catGlyph(name) {
  const s = String(name ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  return s ? CAT_GLYPHS.find(([, re]) => re.test(s))?.[0] : undefined;
}

/** Deslizar linha: px de folga antes de travar a direção, fração da largura que confirma e velocidade (px/ms) de "peteleco". */
export const SWIPE = { slop: 10, ratio: 0.4, flick: 0.5 };
/**
 * Decide o gesto pelo deslocamento (dx, dy), velocidade horizontal (vx, px/ms) e largura da linha.
 * 'pending' = ainda dentro da folga; 'scroll' = vertical domina (larga o gesto, a página rola);
 * 'right'/'left' = passou do limiar (ou peteleco no mesmo sentido); 'none' = horizontal, aquém do limiar (volta).
 */
export function swipeIntent(dx, dy, vx, width) {
  const ax = Math.abs(dx), ay = Math.abs(dy);
  if (Math.max(ax, ay) < SWIPE.slop) return 'pending';
  if (ay >= ax) return 'scroll';
  const far = ax >= width * SWIPE.ratio;
  const flick = ax >= SWIPE.slop * 3 && Math.abs(vx) >= SWIPE.flick && Math.sign(vx) === Math.sign(dx);
  return far || flick ? (dx > 0 ? 'right' : 'left') : 'none';
}
