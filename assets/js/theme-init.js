/* Apply the saved color theme before first paint (kept external so script-src stays 'self'). */
(() => {
  try {
    const saved = localStorage.getItem('sv-theme');
    document.documentElement.dataset.theme = saved === 'dark' ? 'dark' : 'light';
  } catch (err) {
    /* Storage blocked — keep the default light theme. */
  }
})();
