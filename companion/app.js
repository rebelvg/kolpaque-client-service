/* global companionStorage, decodeBase64Url */
const statusText = document.querySelector('#status');
const message = document.querySelector('#message');
const install = document.querySelector('#install');
const form = document.querySelector('#pairing');
const code = document.querySelector('#code');
const enable = document.querySelector('#enable');
const alertName = document.querySelector('#alert-name');
const alertTime = document.querySelector('#alert-time');

let registration;
let publicKey;
let subscription;
let pairing = {};
let readyToSubscribe = false;
let busy = false;
let selectedAlertId = location.hash.slice(1);

function inform(text) {
  message.textContent = text;
  message.hidden = !text;
}

async function request(path, { method = 'GET', body, credential } = {}) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (credential) headers.Authorization = `Bearer ${credential}`;
  const response = await fetch(`./api/v1/${path}`, {
    method,
    headers,
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) {
    const { error } = await response.json().catch(() => ({}));
    throw Object.assign(
      new Error(error ?? 'The companion relay could not be reached.'),
      {
        status: response.status,
      },
    );
  }
  return response.status === 204 ? undefined : response.json();
}

function showControls() {
  form.hidden = !registration || Boolean(pairing.active || pairing.pending);
  form.querySelector('button').disabled = busy || !publicKey;
  enable.hidden = !readyToSubscribe;
  enable.disabled = busy;
}

async function savePairing(next) {
  await companionStorage.write('pairing', next);
  pairing = next;
}

async function checkPairing() {
  readyToSubscribe = false;
  const phone = pairing.pending ?? pairing.active;
  if (!phone) {
    statusText.textContent =
      'Get a pairing code from Kolpaque desktop settings.';
    return;
  }

  let state;
  try {
    state = await request('phone', { credential: phone.credential });
  } catch (error) {
    if (error.status !== 410) {
      statusText.textContent =
        'Could not verify the connection. Try again when online.';
      return;
    }
    await savePairing(pairing.pending ? { active: pairing.active } : {});
    await checkPairing();
    return;
  }

  if (state.paired && pairing.pending) {
    await savePairing({ active: phone });
  }

  if (Notification.permission === 'denied') {
    statusText.textContent =
      'Notifications are blocked. Allow them in your device or browser settings.';
    return;
  }

  subscription = await registration.pushManager.getSubscription();
  if (
    state.paired &&
    state.subscribed &&
    subscription &&
    Notification.permission === 'granted'
  ) {
    statusText.textContent = 'Paired. Notifications are enabled.';
    return;
  }

  if (state.paired && !state.subscribed && subscription) {
    await subscription.unsubscribe();
    subscription = null;
  }

  statusText.textContent =
    'Enable notifications to receive alerts from your desktop.';
  readyToSubscribe = Boolean(publicKey);
}

async function showAlert(requestedId) {
  const alerts = (await companionStorage.read('alerts')) ?? [];
  const { active, pending } = (await companionStorage.read('pairing')) ?? {};
  const accessible = alerts.filter(
    ({ pairingId }) => pairingId === active?.id || pairingId === pending?.id,
  );
  const alert =
    accessible.find(({ id }) => id === requestedId) ?? accessible[0];
  alertName.textContent = alert?.name ?? 'No alerts yet.';
  alertTime.hidden = !alert;
  if (alert) {
    const date = new Date(alert.time);
    alertTime.dateTime = date.toISOString();
    alertTime.textContent = date.toLocaleString();
  }
}

async function run(action) {
  if (busy) return;
  busy = true;
  showControls();
  inform('');
  try {
    await action();
  } catch (error) {
    inform(
      error.status
        ? error.message
        : 'Something went wrong. Check your connection and try again.',
    );
  } finally {
    busy = false;
    showControls();
  }
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  void run(async () => {
    const [version, id, token, key, extra] = code.value.trim().split('.');
    if (
      version !== 'klpq1' ||
      !/^[0-9a-f-]{36}$/.test(id ?? '') ||
      !/^[A-Za-z0-9_-]{43}$/.test(token ?? '') ||
      !/^[A-Za-z0-9_-]{43}$/.test(key ?? '') ||
      extra !== undefined
    ) {
      inform('Paste the complete pairing code from the desktop app.');
      return;
    }

    const encryptionKey = await crypto.subtle.importKey(
      'raw',
      decodeBase64Url(key),
      'AES-GCM',
      false,
      ['decrypt'],
    );
    const { credential } = await request('claims', {
      method: 'POST',
      body: { id, token },
    });
    await savePairing({
      ...pairing,
      pending: { id, credential, key: encryptionKey },
    });
    code.value = '';
    await checkPairing();
  });
});

enable.addEventListener('click', () => {
  if (!readyToSubscribe) return;
  void run(async () => {
    const phone = pairing.pending ?? pairing.active;
    try {
      subscription ??= await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: publicKey,
      });
    } catch (error) {
      if (error.name === 'NotAllowedError') {
        await checkPairing();
        inform('Allow notifications to receive desktop alerts.');
        return;
      }
      throw error;
    }
    try {
      await request('subscription', {
        method: 'PUT',
        credential: phone.credential,
        body: subscription.toJSON(),
      });
    } catch (error) {
      if (error.status === 410) {
        await checkPairing();
      }
      throw error;
    }

    await savePairing({ active: phone });
    await checkPairing();
  });
});

async function initialize() {
  const standalone =
    matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  const appleMobile =
    /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (appleMobile && !standalone) {
    install.hidden = false;
    statusText.textContent = 'Install to receive notifications.';
    return;
  }
  if (
    !('serviceWorker' in navigator) ||
    !('PushManager' in window) ||
    !('Notification' in window)
  ) {
    statusText.textContent = 'Notifications are unavailable in this browser.';
    return;
  }

  pairing = (await companionStorage.read('pairing')) ?? {};
  await showAlert(selectedAlertId);
  navigator.serviceWorker.addEventListener('message', (event) => {
    if (event.data?.type === 'companion-alert') {
      selectedAlertId = event.data.id;
      void showAlert(selectedAlertId).catch(() => {});
    }
  });

  registration = await navigator.serviceWorker.register('./sw.js');
  registration = await navigator.serviceWorker.ready;
  await refresh();
}

async function refresh() {
  if (!publicKey) {
    try {
      publicKey = decodeBase64Url((await request('config')).publicKey);
    } catch {
      statusText.textContent =
        'The companion relay is unavailable. Try again when online.';
      return;
    }
  }
  pairing = (await companionStorage.read('pairing')) ?? {};
  await checkPairing();
  await showAlert(selectedAlertId);
}

void run(initialize);
window.addEventListener('focus', () => {
  if (registration?.active) void run(refresh);
});
window.addEventListener('online', () => {
  if (registration?.active) void run(refresh);
});
