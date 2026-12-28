/* global companionStorage, decodeBase64Url */
importScripts('./storage.js');

const cacheName = 'kolpaque-companion-v9';
const shell = new Set(
  [
    './',
    './app.js',
    './live.js',
    './qr-decoder.js',
    './storage.js',
    './styles.css',
    './manifest.webmanifest',
    './icon-192.png',
    './icon-512.png',
  ].map((path) => new URL(path, self.registration.scope).href),
);

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(cacheName).then((cache) => cache.addAll([...shell])),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter(
            (key) => key.startsWith('kolpaque-companion-') && key !== cacheName,
          )
          .map((key) => caches.delete(key)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET' || !shell.has(event.request.url)) {
    return;
  }
  event.respondWith(
    (async () => {
      const cache = await caches.open(cacheName);
      try {
        const response = await fetch(event.request);
        if (response.ok) {
          await cache.put(event.request, response.clone());
        }
        return response;
      } catch (error) {
        const cached = await cache.match(event.request);
        if (cached) return cached;
        throw error;
      }
    })(),
  );
});

// Send only the event ID and outcome. Receipt failures must not block display.
async function acknowledge(pairing, id, outcome) {
  try {
    const response = await fetch('./api/v1/receipts', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${pairing.credential}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ id, outcome }),
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) {
      console.warn('companion_push_receipt_failed', id, response.status);
    }
  } catch (error) {
    console.warn('companion_push_receipt_failed', id, error.name);
  }
}

async function receiveAlert(data) {
  let pairing;
  let envelope;
  let payload;
  try {
    envelope = data.json();
    if (envelope.v !== 1) {
      console.warn('companion_push_unsupported_version', envelope.id);
      return;
    }
    const { active, pending } = (await companionStorage.read('pairing')) ?? {};
    pairing = [active, pending].find((item) => item?.id === envelope.pairingId);
    if (!pairing) {
      console.warn('companion_push_pairing_not_found', envelope.id);
      return;
    }
    const plaintext = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: decodeBase64Url(envelope.iv),
        additionalData: new TextEncoder().encode(
          `1:${envelope.pairingId}:${envelope.id}`,
        ),
      },
      pairing.key,
      decodeBase64Url(envelope.ciphertext),
    );
    payload = JSON.parse(new TextDecoder().decode(plaintext));
    if (
      !['live', 'test'].includes(payload.type) ||
      typeof payload.name !== 'string' ||
      !Number.isFinite(payload.time)
    ) {
      console.warn('companion_push_invalid_payload', envelope.id);
      return acknowledge(pairing, envelope.id, 'invalid_payload');
    }
  } catch (error) {
    console.warn('companion_push_decode_failed', envelope?.id, error.name);
    if (pairing) return acknowledge(pairing, envelope.id, 'decode_failed');
    return;
  }

  const alert = { ...payload, id: envelope.id, pairingId: envelope.pairingId };
  try {
    if (!(await companionStorage.recordAlert(alert))) {
      console.info('companion_push_already_recorded_or_unpaired', alert.id);
      return acknowledge(pairing, alert.id, 'duplicate_or_unpaired');
    }
    console.info('companion_push_recorded', alert.id);
  } catch (error) {
    console.warn('companion_push_history_failed', alert.id, error.name);
    await acknowledge(pairing, alert.id, 'history_failed');
    throw error;
  }
  const name = alert.type === 'live' && alert.name.trim();
  const showName =
    name &&
    (await companionStorage
      .readShowChannelNames(alert.pairingId)
      .catch(() => false));
  const body =
    alert.type === 'test'
      ? 'Test notification received'
      : showName
        ? `${name} is live`
        : 'A stream is live';
  try {
    await self.registration.showNotification('Kolpaque', {
      body,
      icon: './icon-192.png',
      tag: alert.id,
      data: { id: alert.id },
    });
    console.info('companion_push_notification_shown', alert.id);
  } catch (error) {
    console.warn('companion_push_notification_failed', alert.id, error.name);
    await acknowledge(pairing, alert.id, 'notification_failed');
    throw error;
  }

  await Promise.all([acknowledge(pairing, alert.id, 'shown'), notifyClients()]);
}

async function notifyClients() {
  for (const client of await self.clients.matchAll({ type: 'window' })) {
    client.postMessage({ type: 'companion-alert' });
  }
}

self.addEventListener('push', (event) => {
  if (event.data) event.waitUntil(receiveAlert(event.data));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    (async () => {
      const url = new URL(self.registration.scope);
      if (event.notification.data?.id) url.hash = event.notification.data.id;
      const clients = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });
      const existing = clients.find(
        (client) => new URL(client.url).pathname === url.pathname,
      );
      if (existing) {
        await existing.focus();
        existing.postMessage({
          type: 'companion-alert',
          id: event.notification.data?.id,
        });
        return;
      }
      await self.clients.openWindow(url.href);
    })(),
  );
});
