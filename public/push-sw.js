self.addEventListener('fetch', () => {
  // Empty fetch handler to satisfy PWA requirements
});

self.addEventListener('push', function(event) {
  let data = {};
  if (event.data) {
    try {
      data = event.data.json();
    } catch {
      data = { body: event.data.text() };
    }
  }

  // SE-016: Stöd både data.data.url (support) och toppnivå data.url (påminnelser), samt distinkta tags
  const targetUrl = (data.data && data.data.url) || data.url || '/';
  const title = data.title || 'Nytt meddelande';
  const options = {
    body: data.body || 'Du har fått ett nytt meddelande.',
    icon: data.icon || '/icon-192x192.png',
    badge: data.badge || '/icon-192x192.png',
    vibrate: [200, 100, 200, 100, 200, 100, 200],
    data: { ...(data.data || {}), url: targetUrl },
    tag: data.tag || 'smartekonomi-notification',
    renotify: true,
  };

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then(() => {
      return self.registration.showNotification(title, options);
    })
  );
});

self.addEventListener('notificationclick', function(event) {
  event.notification.close();

  const urlToOpen = (event.notification.data && event.notification.data.url) || '/';
  const origin = self.location && self.location.origin ? self.location.origin : '';
  const targetUrl = new URL(urlToOpen, origin || 'https://smartekonomi.nu');

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async function(clientList) {
      let sameOriginClient = null;
      for (let i = 0; i < clientList.length; i++) {
        const client = clientList[i];
        try {
          const clientUrl = new URL(client.url);
          if (origin && clientUrl.origin !== origin) continue;
          // SE-016: Exakt pathname-matchning först (så '/' inte träffar '/admin' utan navigering)
          if (clientUrl.pathname === targetUrl.pathname && 'focus' in client) {
            return client.focus();
          }
          if (!sameOriginClient) sameOriginClient = client;
        } catch {
          // Ignorera ogiltig klient-URL
        }
      }

      if (sameOriginClient) {
        if ('navigate' in sameOriginClient && typeof sameOriginClient.navigate === 'function') {
          await sameOriginClient.navigate(targetUrl.pathname + targetUrl.search + targetUrl.hash);
        }
        if ('focus' in sameOriginClient) {
          return sameOriginClient.focus();
        }
      }

      if (clients.openWindow) {
        return clients.openWindow(targetUrl.pathname + targetUrl.search + targetUrl.hash);
      }
      return undefined;
    })
  );
});
