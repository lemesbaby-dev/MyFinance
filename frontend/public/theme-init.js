// Roda síncrono no <head>, antes do CSS: evita piscar o tema/paleta/destaque errados. Externo porque a CSP não aceita script inline.
// Mesma regra de src/lib/theme.js.
try {
  var d = document.documentElement, t = localStorage.getItem('mf.theme'), c = localStorage.getItem('mf.cvd'), a = localStorage.getItem('mf.accent');
  if (t === 'light' || t === 'dark') d.dataset.theme = t;
  if (c === 'on') d.dataset.cvd = 'on';
  if (a === 'salvia' || a === 'indigo' || a === 'framboesa') d.dataset.accent = a;
} catch (e) { /* sem storage: segue o sistema */ }
