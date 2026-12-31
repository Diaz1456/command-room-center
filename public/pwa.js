if ('serviceWorker' in navigator && window.location.protocol !== 'file:') {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).then((reg) => {
      window.AegisPwa = {
        rememberDevice(identity) {
          const worker = reg.active || navigator.serviceWorker.controller;
          if (!worker || !identity) return;
          worker.postMessage({ type: 'AEGIS_LAST_DEVICE', deviceId: identity.deviceId, name: identity.name });
        },
        notifyPaused(identity) {
          // Browser limitation: Notification permission requires a prior user gesture;
          // only show a resume notification when permission was already granted.
          if (!('Notification' in window) || Notification.permission !== 'granted' || !identity) return;
          const worker = reg.active || navigator.serviceWorker.controller;
          if (!worker) return;
          worker.postMessage({
            type: 'AEGIS_SHOW_RESUME',
            name: identity.name,
            url: `/camera?resume=1&device=${encodeURIComponent(identity.deviceId)}`
          });
        }
      };
    }).catch((err) => {
      console.warn('[PWA] service worker registration failed', err);
    });
  });
}
