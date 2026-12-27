/* Doc service worker — web push + app-icon badge (no caching, the app always loads fresh) */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('push', e => {
  let d = {}; try { d = e.data ? e.data.json() : {}; } catch (_) {}
  const n = Math.max(0, Math.min(9999, +d.badge || 0));
  e.waitUntil((async () => {
    try { if (self.navigator && self.navigator.setAppBadge) { n ? await self.navigator.setAppBadge(n) : await self.navigator.clearAppBadge(); } } catch (_) {}
    await self.registration.showNotification(d.title || 'Doc', { body: d.body || '', tag: d.tag || 'doc', icon: '/icon-192.png', badge: '/favicon-48.png', data: { n } });
  })());
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(l => { for (const c of l) if ('focus' in c) return c.focus(); return self.clients.openWindow('/'); }));
});
