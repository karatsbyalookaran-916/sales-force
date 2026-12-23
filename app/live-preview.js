(() => {
  // The presentation reloads its embedded calculators together with the parent.
  if (window.top !== window) return;

  const loadedVersion = document.currentScript.dataset.version;
  const editing = (page) => page?.querySelector('dialog[open], .brochure-editing, .pdf-export-staging')
    || page?.activeElement?.matches('input, select, textarea, [contenteditable="true"]');

  async function checkForChanges() {
    try {
      const response = await fetch('/__karats-preview', { cache: 'no-store', signal: AbortSignal.timeout(3000) });
      if (response.ok) {
        const { version } = await response.json();
        if (version !== loadedVersion && !document.fullscreenElement
          && !editing(document) && !editing(document.activeElement?.contentDocument)) {
          window.dispatchEvent(new Event('karats-preview-reload'));
          location.reload();
          return;
        }
      }
    } catch {
      // The local server may be restarting. Keep the page open and try again.
    }
    setTimeout(checkForChanges, 1000);
  }

  setTimeout(checkForChanges, 1000);
})();
