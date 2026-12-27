/* global companionStorage, companionLiveView, decodeBase64Url, jsQR */
const statusText = document.querySelector('#status');
const message = document.querySelector('#message');
const install = document.querySelector('#install');
const form = document.querySelector('#pairing');
const code = document.querySelector('#code');
const scan = document.querySelector('#scan');
const scanner = document.querySelector('#scanner');
const video = document.querySelector('#camera');
const scanned = document.querySelector('#scanned');
const confirmPairing = document.querySelector('#confirm-pairing');
const enable = document.querySelector('#enable');
const alertHistory = document.querySelector('#alert-history');
const alertEmpty = document.querySelector('#alert-empty');
const addChannelSection = document.querySelector('#add-channel');
const addChannelForm = document.querySelector('#add-channel-form');
const channelUrl = document.querySelector('#channel-url');
const channelRequestStatus = document.querySelector('#channel-request-status');
const channelRequests = document.querySelector('#channel-requests');

let registration;
let publicKey;
let subscription;
let pairing = {};
let readyToSubscribe = false;
let busy = false;
let actionGeneration = 0;
let refreshingLive = false;
let scanSession;
let scannedCode = takePairingLink();
let selectedAlertId = location.hash.slice(1);
let selectedAlertRow;
let displayedHistory;
let historyRequest = 0;
let channelRequestPairingId;
let channelRequestKey;
let channelRequestGeneration = 0;
let pendingChannelSubmission;
let displayedChannelRequests;

function pairingCode(value) {
  const [version, id, token, key, extra] = value.trim().split('.');
  if (
    version === 'klpq1' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      id ?? '',
    ) &&
    /^[A-Za-z0-9_-]{43}$/.test(token ?? '') &&
    /^[A-Za-z0-9_-]{43}$/.test(key ?? '') &&
    extra === undefined
  ) {
    return { id, token, key };
  }
}

function readPairingLink(url) {
  if (
    url.origin === location.origin &&
    url.pathname === location.pathname &&
    !url.search &&
    !url.username &&
    !url.password &&
    url.hash.startsWith('#pair=')
  ) {
    const value = url.hash.slice('#pair='.length);
    if (pairingCode(value)) return value;
  }
}

function takePairingLink() {
  const url = new URL(location.href);
  if (!url.hash.startsWith('#pair=')) return;
  const value = readPairingLink(url);
  history.replaceState(history.state, '', url.pathname + url.search);
  return value;
}

function inform(text) {
  if (message.textContent === text) return;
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
  const canPair = Boolean(registration && !pairing.active && !pairing.pending);
  const showForm = canPair && !scannedCode && !scanSession;
  form.hidden = !showForm;
  form.querySelector('button').disabled = busy || !publicKey;
  scan.hidden =
    !showForm ||
    !navigator.mediaDevices?.getUserMedia ||
    typeof jsQR !== 'function';
  scan.disabled = busy || !publicKey;
  scanner.hidden = !scanSession;
  scanned.hidden = !canPair || !scannedCode;
  confirmPairing.disabled = busy || !publicKey;
  enable.hidden = !readyToSubscribe;
  enable.disabled = busy;
  companionLiveView.setBusy(busy);
  showChannelControls();
}

function showChannelStatus(text) {
  channelRequestStatus.textContent = text;
  channelRequestStatus.hidden = !text;
}

function showChannelControls() {
  if (!addChannelSection) return;
  const phoneId = pairing.active?.id;
  if (phoneId !== channelRequestPairingId) {
    channelRequestPairingId = phoneId;
    channelRequestKey = undefined;
    pendingChannelSubmission = undefined;
    displayedChannelRequests = undefined;
    channelRequestGeneration++;
    channelUrl.value = '';
    channelRequests.replaceChildren();
    channelRequests.hidden = true;
    showChannelStatus(phoneId ? 'Waiting for the desktop to connect.' : '');
  }
  addChannelSection.hidden = !phoneId;
  channelUrl.disabled = busy || !channelRequestKey;
  addChannelForm.querySelector('button').disabled = channelUrl.disabled;
}

function encodeBase64Url(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

async function updateChannelRequests(phone, state) {
  if (!addChannelSection || phone.id !== pairing.active?.id || !state.paired)
    return;
  showChannelControls();
  const generation = ++channelRequestGeneration;
  const capsule = state.channelRequestKey;
  if (!capsule) {
    channelRequestKey = undefined;
    displayedChannelRequests = undefined;
    channelRequests.replaceChildren();
    channelRequests.hidden = true;
    showChannelStatus('Waiting for the desktop to connect.');
    showChannelControls();
    return;
  }

  if (!channelRequestKey) {
    try {
      const plaintext = await crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: decodeBase64Url(capsule.iv),
          additionalData: new TextEncoder().encode(`1:channel-key:${phone.id}`),
        },
        phone.key,
        decodeBase64Url(capsule.ciphertext),
      );
      const key = await crypto.subtle.importKey(
        'raw',
        decodeBase64Url(new TextDecoder().decode(plaintext)),
        'AES-GCM',
        false,
        ['encrypt', 'decrypt'],
      );
      if (
        generation !== channelRequestGeneration ||
        phone.id !== pairing.active?.id
      )
        return;
      channelRequestKey = key;
      showChannelStatus('');
      showChannelControls();
    } catch {
      if (generation === channelRequestGeneration) {
        showChannelStatus('Could not read the desktop’s channel request key.');
      }
      return;
    }
  }

  const key = channelRequestKey;
  const requests = Array.isArray(state.channelRequests)
    ? state.channelRequests
    : [];
  requests.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const signature = JSON.stringify(
    requests.map(({ id, outcome }) => [id, outcome]),
  );
  if (signature === displayedChannelRequests) return;
  const rows = await Promise.all(
    requests.map(async (entry) => {
      const row = document.createElement('li');
      const name = document.createElement('span');
      const detail = document.createElement('small');
      try {
        const plaintext = await crypto.subtle.decrypt(
          {
            name: 'AES-GCM',
            iv: decodeBase64Url(entry.iv),
            additionalData: new TextEncoder().encode(
              `1:channel-request:${phone.id}:${entry.id}`,
            ),
          },
          key,
          decodeBase64Url(entry.ciphertext),
        );
        name.textContent = new TextDecoder().decode(plaintext);
      } catch {
        name.textContent = 'Channel request';
      }
      detail.textContent =
        {
          added: 'Added to desktop',
          already_present: 'Already in your channel list',
          invalid: 'Rejected by desktop',
        }[entry.outcome] ?? 'Waiting for desktop';
      row.append(name, detail);
      return row;
    }),
  );
  if (
    generation !== channelRequestGeneration ||
    phone.id !== pairing.active?.id
  )
    return;
  displayedChannelRequests = signature;
  channelRequests.replaceChildren(...rows);
  channelRequests.hidden = rows.length === 0;
}

addChannelForm?.addEventListener('submit', (event) => {
  event.preventDefault();
  const phone = pairing.active;
  const key = channelRequestKey;
  if (busy || !phone || !key) return;

  let url;
  try {
    url = new URL(channelUrl.value.trim());
    if (
      !url.hostname ||
      !['http:', 'https:', 'rtmp:', 'rtmps:'].includes(url.protocol) ||
      url.href.length > 2048
    ) {
      throw new Error('Invalid URL');
    }
  } catch {
    showChannelStatus('Enter a valid HTTP, HTTPS or RTMP channel URL.');
    return;
  }

  void run(async () => {
    showChannelStatus('Sending channel request…');
    try {
      if (pendingChannelSubmission?.url !== url.href) {
        const id = crypto.randomUUID();
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const ciphertext = await crypto.subtle.encrypt(
          {
            name: 'AES-GCM',
            iv,
            additionalData: new TextEncoder().encode(
              `1:channel-request:${phone.id}:${id}`,
            ),
          },
          key,
          new TextEncoder().encode(url.href),
        );
        pendingChannelSubmission = {
          url: url.href,
          body: {
            id,
            iv: encodeBase64Url(iv),
            ciphertext: encodeBase64Url(ciphertext),
          },
        };
      }
      await request('channel-requests', {
        method: 'POST',
        credential: phone.credential,
        body: pendingChannelSubmission.body,
      });
      pendingChannelSubmission = undefined;
      channelUrl.value = '';
      showChannelStatus(
        'Request sent. The desktop will add the channel when connected.',
      );
    } catch (error) {
      showChannelStatus(
        error.status
          ? error.message
          : 'Could not confirm the request. Try again when online.',
      );
    }
  });
});

async function savePairing(next) {
  await companionStorage.write('pairing', next);
  pairing = next;
  companionLiveView.setPairing(next.active);
  void showAlertHistory().catch(() => {});
}

async function checkPairing() {
  readyToSubscribe = false;
  const phone = pairing.pending ?? pairing.active;
  if (!phone) {
    statusText.textContent =
      'Open Phone Companion in Kolpaque desktop settings to get a pairing code.';
    return;
  }

  let state;
  try {
    state = await request('phone', { credential: phone.credential });
  } catch (error) {
    if (error.status !== 410) {
      companionLiveView.connectionUnavailable?.(phone);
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
  if (state.paired) {
    await companionLiveView.update(phone, state);
    await updateChannelRequests(phone, state);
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

async function showAlertHistory(scrollToSelected = false) {
  const requestId = ++historyRequest;
  const alerts = await companionStorage.readRecentAlerts();
  if (requestId !== historyRequest) return;

  const timeFor = (alert) => alert.receivedAt ?? alert.time;
  alerts.sort((a, b) => timeFor(b) - timeFor(a));
  const history = JSON.stringify([
    selectedAlertId,
    ...alerts.map(({ id }) => id),
  ]);
  if (history !== displayedHistory) {
    displayedHistory = history;
    selectedAlertRow = undefined;
    const rows = alerts.map((alert) => {
      const row = document.createElement('li');
      const name = document.createElement('span');
      const time = document.createElement('time');
      const date = new Date(timeFor(alert));
      name.textContent =
        alert.type === 'test'
          ? 'Test notification'
          : alert.name.trim() || 'A stream is live';
      time.dateTime = date.toISOString();
      time.textContent = date.toLocaleString([], {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      });
      if (alert.id === selectedAlertId) {
        row.setAttribute('aria-current', 'true');
        selectedAlertRow = row;
      }
      row.append(name, time);
      return row;
    });
    alertHistory.replaceChildren(...rows);
    alertHistory.hidden = rows.length === 0;
    alertEmpty.hidden = rows.length !== 0;
  }

  if (scrollToSelected) selectedAlertRow?.scrollIntoView({ block: 'nearest' });
}

async function run(action) {
  if (busy) return;
  busy = true;
  actionGeneration++;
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

companionLiveView.modeInput.addEventListener('change', () => {
  const phone = pairing.active;
  if (!phone || busy) return;
  const mode = companionLiveView.modeInput.value;
  void run(async () => {
    companionLiveView.showModeMessage('');
    try {
      await request('alerts', {
        method: 'PUT',
        credential: phone.credential,
        body: { mode },
      });
      companionLiveView.confirmMode(mode);
      companionLiveView.showModeMessage('Phone alert setting saved.');
    } catch (error) {
      companionLiveView.confirmMode();
      companionLiveView.showModeMessage(
        error.status
          ? error.message
          : 'Could not save your phone alert setting. Try again when online.',
      );
    }
  });
});

async function claimPairing(value) {
  if (pairing.active || pairing.pending) return;
  const invitation = pairingCode(value);
  if (!invitation) {
    inform('Use the complete pairing code from the desktop app.');
    return;
  }

  const { id, token, key } = invitation;
  const encryptionKey = await crypto.subtle.importKey(
    'raw',
    decodeBase64Url(key),
    'AES-GCM',
    false,
    ['decrypt'],
  );
  let credential;
  try {
    ({ credential } = await request('claims', {
      method: 'POST',
      body: { id, token },
    }));
  } catch (error) {
    if (error.status === 410) {
      scannedCode = undefined;
      code.value = '';
    }
    throw error;
  }
  await savePairing({ pending: { id, credential, key: encryptionKey } });
  scannedCode = undefined;
  code.value = '';
  await checkPairing();
}

function stopScan() {
  if (!scanSession) return;
  cancelAnimationFrame(scanSession.frame);
  scanSession.stream?.getTracks().forEach((track) => track.stop());
  scanSession = undefined;
  video.srcObject = null;
  showControls();
}

async function startScan() {
  if (scanSession || scan.disabled || scan.hidden) return;
  const session = {};
  scanSession = session;
  inform('');
  showControls();

  function cameraUnavailable() {
    if (scanSession !== session) return;
    stopScan();
    inform(
      'The camera is unavailable. You can enter the pairing code manually.',
    );
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' } },
      audio: false,
    });
    if (scanSession !== session) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    session.stream = stream;
    video.srcObject = stream;
    await video.play();

    if (scanSession !== session) return;
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) {
      cameraUnavailable();
      return;
    }

    let lastFrame = 0;
    function decodeFrame(now) {
      if (scanSession !== session) return;
      if (video.readyState >= 2 && video.videoWidth && now - lastFrame >= 120) {
        lastFrame = now;
        const scale = Math.min(
          1,
          640 / Math.max(video.videoWidth, video.videoHeight),
        );
        const width = Math.max(1, Math.round(video.videoWidth * scale));
        const height = Math.max(1, Math.round(video.videoHeight * scale));
        if (canvas.width !== width || canvas.height !== height) {
          canvas.width = width;
          canvas.height = height;
        }
        let result;
        try {
          context.drawImage(video, 0, 0, width, height);
          const frame = context.getImageData(0, 0, width, height);
          result = jsQR(frame.data, width, height, {
            inversionAttempts: 'dontInvert',
          });
        } catch {
          cameraUnavailable();
          return;
        }
        if (result) {
          let link;
          try {
            link = new URL(result.data);
          } catch {
            // A QR code can contain arbitrary text.
          }
          scannedCode = link && readPairingLink(link);
          if (scannedCode) {
            stopScan();
            inform('');
            return;
          }
          inform('Scan the pairing QR code from Kolpaque desktop settings.');
        }
      }
      session.frame = requestAnimationFrame(decodeFrame);
    }
    session.frame = requestAnimationFrame(decodeFrame);
  } catch {
    cameraUnavailable();
  }
}

scan.addEventListener('click', () => void startScan());
document.querySelector('#stop-scan').addEventListener('click', () => {
  stopScan();
  inform('');
});
document.querySelector('#clear-scan').addEventListener('click', () => {
  scannedCode = undefined;
  showControls();
});
confirmPairing.addEventListener('click', () => {
  if (scannedCode) void run(() => claimPairing(scannedCode));
});
form.addEventListener('submit', (event) => {
  event.preventDefault();
  void run(() => claimPairing(code.value));
});
window.addEventListener('hashchange', () => {
  const value = takePairingLink();
  if (registration && value && !busy && !pairing.active && !pairing.pending) {
    stopScan();
    scannedCode = value;
    showControls();
  }
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopScan();
  else void refreshLive();
});
window.addEventListener('pagehide', stopScan);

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
    scannedCode = undefined;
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
  companionLiveView.setPairing(pairing.active);
  await showAlertHistory(Boolean(selectedAlertId));
  navigator.serviceWorker.addEventListener('message', (event) => {
    if (event.data?.type === 'companion-alert') {
      if (event.data.id) selectedAlertId = event.data.id;
      void showAlertHistory(Boolean(event.data.id)).catch(() => {});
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
      companionLiveView.connectionUnavailable?.(pairing.active);
      statusText.textContent =
        'The companion relay is unavailable. Try again when online.';
      return;
    }
  }
  pairing = (await companionStorage.read('pairing')) ?? {};
  companionLiveView.setPairing(pairing.active);
  await checkPairing();
  if (pairing.active || pairing.pending) scannedCode = undefined;
  await showAlertHistory();
}

async function refreshLive() {
  const phone = pairing.active;
  if (!phone || document.hidden) return;
  companionLiveView.showAge();
  if (busy || refreshingLive) return;
  refreshingLive = true;
  const generation = actionGeneration;
  let state;
  try {
    state = await request('phone', { credential: phone.credential });
    if (generation === actionGeneration && pairing.active?.id === phone.id) {
      await companionLiveView.update(phone, state);
      await updateChannelRequests(phone, state);
    }
  } catch (error) {
    if (generation === actionGeneration && pairing.active?.id === phone.id) {
      if (error.status === 410) {
        await run(async () => {
          await savePairing({});
          await checkPairing();
        });
      } else if (!state) {
        companionLiveView.connectionUnavailable?.(phone);
      }
    }
  } finally {
    refreshingLive = false;
  }
}

void run(initialize);
setInterval(() => void refreshLive(), 15_000);
setInterval(() => {
  if (!document.hidden) void showAlertHistory().catch(() => {});
}, 60_000);
window.addEventListener('focus', () => {
  if (registration?.active && !scanSession) void run(refresh);
});
window.addEventListener('online', () => {
  if (registration?.active) void run(refresh);
});
window.addEventListener('offline', () => {
  companionLiveView.connectionUnavailable?.(pairing.active);
});
