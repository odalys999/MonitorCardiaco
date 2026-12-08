const preferenceKey = 'monitor-cardiaco.theme';
const modes = ['auto', 'light', 'dark'];

export function initializeTheme(selector, onChange) {
  const system = matchMedia('(prefers-color-scheme: dark)');
  const root = document.documentElement;
  const themeColor = document.querySelector('meta[name="theme-color"]');
  let preference = 'auto';

  try {
    const stored = localStorage.getItem(preferenceKey);
    if (modes.includes(stored)) preference = stored;
  } catch {
    // The current session can still use the selector if storage is unavailable.
  }

  function apply() {
    const systemTheme = system.matches ? 'dark' : 'light';
    root.dataset.theme = preference === 'auto' ? systemTheme : preference;
    themeColor.content = getComputedStyle(root).getPropertyValue('--page').trim();
  }

  selector.value = preference;
  selector.addEventListener('change', () => {
    setPreference(selector.value);
    onChange(preference);
  });

  function setPreference(mode) {
    preference = modes.includes(mode) ? mode : 'auto';
    selector.value = preference;
    apply();
    try {
      localStorage.setItem(preferenceKey, preference);
    } catch {
      // Keep the selected appearance for this page.
    }
  }

  system.addEventListener('change', apply);
  apply();

  return {
    set: setPreference,
    reset() {
      preference = 'auto';
      selector.value = preference;
      apply();
      try { localStorage.removeItem(preferenceKey); } catch { /* Storage may be disabled. */ }
    },
  };
}
