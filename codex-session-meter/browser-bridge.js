if (!window.meter) {
  document.documentElement.dataset.surface = 'codex';
  window.meter = {
    async snapshot(thread) {
      const query = new URLSearchParams({ thread });
      const response = await fetch(`/api/snapshot?${query}`, {
        cache: 'no-store',
        credentials: 'omit',
        headers: { 'X-Codex-Session-Meter': '1' },
      });
      if (!response.ok) throw new Error('Session statistics unavailable');
      return response.json();
    },
  };
}
