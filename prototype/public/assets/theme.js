// Applies the saved theme, or the system's, before the page paints, and wires every .theme-toggle button.
(() => {
  const root = document.documentElement;
  const system = matchMedia('(prefers-color-scheme: dark)');
  const saved = () => { try { return localStorage.getItem('fm_theme'); } catch { return null; } };
  const set = (theme) => {
    root.dataset.theme = theme;
    document.querySelectorAll('.theme-toggle').forEach((b) => {
      const label = theme === 'dark' ? 'Switch to the light theme' : 'Switch to the dark theme';
      b.setAttribute('aria-label', label);
      b.title = label;
    });
  };
  const apply = () => set(saved() || root.dataset.theme || (system.matches ? 'dark' : 'light'));
  set(saved() || (system.matches ? 'dark' : 'light'));
  system.addEventListener('change', () => { if (!saved()) set(system.matches ? 'dark' : 'light'); });
  document.addEventListener('DOMContentLoaded', apply);
  document.addEventListener('click', (e) => {
    if (!(e.target instanceof Element) || !e.target.closest('.theme-toggle')) return;
    const next = root.dataset.theme === 'dark' ? 'light' : 'dark';
    try { localStorage.setItem('fm_theme', next); } catch { /* storage blocked: switch for this page only */ }
    set(next);
  });
  window.fmTheme = { apply };
})();
