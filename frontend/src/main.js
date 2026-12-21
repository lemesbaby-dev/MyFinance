import './tokens.css';
import './fonts.css';
import './app.css';
import { mount } from 'svelte';
import App from './App.svelte';
import { applyTheme } from './lib/theme.js';

applyTheme(); // <meta theme-color> segue o tema escolhido já na abertura (theme-init.js roda antes do CSS e não lê a cor)

if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

// Chrome/Android avisa que dá para instalar; guardamos o evento para o botão "Instalar" (aba Mais).
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  window.__installPrompt = e;
  window.dispatchEvent(new Event('installable'));
});

export default mount(App, { target: document.getElementById('app') });
