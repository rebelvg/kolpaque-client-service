/* global companionStorage, decodeBase64Url */
const companionLiveView = (() => {
  const liveSection = document.querySelector('#live-channels');
  const liveStatus = document.querySelector('#live-status');
  const presence = document.querySelector('#desktop-presence');
  const list = document.querySelector('#live-list');
  const settings = document.querySelector('#phone-alerts');
  const filter = document.querySelector('#alert-filter');
  const previewInput = document.querySelector('#show-channel-names');
  const previewStatus = document.querySelector('#preview-status');
  const modeInput = document.querySelector('#alert-mode');
  const modeStatus = document.querySelector('#alert-mode-status');
  const modes = new Set(['desktop', 'all', 'pinned', 'off']);
  const serviceNames = {
    'kolpaque-rtmp': 'Kolpaque',
    twitch: 'Twitch',
    kick: 'Kick',
    chaturbate: 'Chaturbate',
    custom: 'Custom',
  };

  let pairingId;
  let live;
  let lastHeartbeatAt;
  let lastCheckedAt;
  let relayState = 'checking';
  let confirmedMode = 'desktop';
  const offlineAfter = 120_000;

  function showPresence() {
    if (!presence) return;
    presence.hidden = !pairingId;
    if (!pairingId) return;

    let state = relayState;
    if (relayState === 'reachable') {
      const now = Date.now();
      if (now - lastCheckedAt > 45_000) state = 'checking';
      else if (!Number.isFinite(lastHeartbeatAt)) state = 'waiting';
      else state = now - lastHeartbeatAt >= offlineAfter ? 'offline' : 'online';
    }
    const text = {
      checking: 'Checking…',
      waiting: 'Waiting for desktop',
      unknown: 'Connection unknown',
      online: 'Online',
      offline: 'Offline',
    }[state];
    if (presence.dataset.state !== state) {
      presence.dataset.state = state;
      presence.textContent = text;
    }
  }

  function connectionUnavailable(phone) {
    if (!phone || phone.id !== pairingId) return;
    relayState = 'unknown';
    showPresence();
  }

  function showAge() {
    showPresence();
    if (!live) return;
    const time = new Date(live.updatedAt).toLocaleTimeString([], {
      hour: 'numeric',
      minute: '2-digit',
    });
    const text =
      live.count === 0
        ? 'No channels are live.'
        : live.count === live.channels.length
          ? `${live.count} live`
          : `Showing ${live.channels.length} of ${live.count} live`;
    const age =
      Date.now() - live.updatedAt >= offlineAfter
        ? `May be stale. Updated ${time}.`
        : `Updated ${time}.`;
    const status = `${text} ${age}`;
    if (liveStatus.textContent !== status) liveStatus.textContent = status;
  }

  function watchUrl(value) {
    if (typeof value !== 'string') return;
    try {
      const url = new URL(value);
      if (
        (url.protocol === 'https:' || url.protocol === 'http:') &&
        !url.username &&
        !url.password
      ) {
        return url.href;
      }
    } catch {
      // Older or invalid snapshots can still show the channel name.
    }
  }

  function renderChannels(channels) {
    const rows = channels.map((channel) => {
      const row = document.createElement('li');
      const url = watchUrl(channel.watchUrl);
      const content = document.createElement(url ? 'a' : 'div');
      const name = document.createElement('span');
      const detail = document.createElement('small');
      const service = channel.service.startsWith('youtube-')
        ? 'YouTube'
        : (serviceNames[channel.service] ?? '');
      content.className = 'live-row';
      if (url) {
        content.href = url;
        content.target = '_blank';
        content.rel = 'noopener noreferrer';
      }
      name.textContent = channel.name;
      detail.textContent = [service, channel.pinned ? 'Pinned' : '']
        .filter(Boolean)
        .join(' · ');
      if (Number.isFinite(channel.liveSince) && channel.liveSince > 0) {
        const startedAt = new Date(channel.liveSince);
        if (!Number.isNaN(startedAt.getTime())) {
          const time = document.createElement('time');
          time.dateTime = startedAt.toISOString();
          time.title = startedAt.toLocaleString();
          time.textContent = startedAt.toLocaleTimeString([], {
            hour: 'numeric',
            minute: '2-digit',
          });
          if (detail.textContent) detail.append(' · ');
          detail.append('Live since ', time);
        }
      }
      content.append(name, detail);
      row.append(content);
      return row;
    });
    list.replaceChildren(...rows);
    list.hidden = rows.length === 0;
  }

  async function showSnapshot(phone, snapshot) {
    const updatedAt = Date.parse(snapshot.updatedAt);
    if (!Number.isFinite(updatedAt) || (live && updatedAt <= live.updatedAt))
      return;

    const plaintext = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: decodeBase64Url(snapshot.iv),
        additionalData: new TextEncoder().encode(`1:live:${phone.id}`),
      },
      phone.key,
      decodeBase64Url(snapshot.ciphertext),
    );
    const value = JSON.parse(new TextDecoder().decode(plaintext));
    if (
      !Number.isSafeInteger(value.count) ||
      !Array.isArray(value.channels) ||
      value.count < value.channels.length ||
      !value.channels.every(
        (channel) =>
          typeof channel?.name === 'string' &&
          typeof channel.service === 'string' &&
          typeof channel.pinned === 'boolean',
      )
    ) {
      throw new Error('Invalid live-channel snapshot.');
    }

    if (phone.id !== pairingId || (live && updatedAt <= live.updatedAt)) return;
    if (JSON.stringify(value.channels) !== JSON.stringify(live?.channels)) {
      renderChannels(value.channels);
    }
    live = { ...value, updatedAt };
    showAge();
    return true;
  }

  function showPreviewStatus(text) {
    previewStatus.textContent = text;
    previewStatus.hidden = !text;
  }

  async function loadPreview(phoneId) {
    previewInput.checked = false;
    previewInput.disabled = true;
    showPreviewStatus('');
    if (!phoneId) return;

    try {
      const enabled = await companionStorage.readShowChannelNames(phoneId);
      if (pairingId === phoneId) {
        previewInput.checked = enabled;
        previewInput.disabled = false;
      }
    } catch {
      if (pairingId === phoneId)
        showPreviewStatus('Could not load this setting.');
    }
  }

  previewInput.addEventListener('change', async () => {
    const phoneId = pairingId;
    if (!phoneId) return;
    const enabled = previewInput.checked;
    previewInput.disabled = true;
    showPreviewStatus('');
    try {
      await companionStorage.writeShowChannelNames(phoneId, enabled);
    } catch {
      if (pairingId === phoneId) {
        previewInput.checked = !enabled;
        showPreviewStatus('Could not save this setting.');
      }
    } finally {
      if (pairingId === phoneId) previewInput.disabled = false;
    }
  });

  function setPairing(phone) {
    if (pairingId === phone?.id) return;
    pairingId = phone?.id;
    live = undefined;
    lastHeartbeatAt = undefined;
    lastCheckedAt = undefined;
    relayState = 'checking';
    showPresence();
    confirmedMode = 'desktop';
    list.replaceChildren();
    list.hidden = true;
    settings.hidden = !phone;
    filter.hidden = true;
    showModeMessage('');
    void loadPreview(pairingId);
    liveSection.hidden = !phone;
    liveStatus.textContent = 'Waiting for the desktop to send its live list.';
    if (phone) {
      void companionStorage
        .read('liveSnapshot')
        .then((cached) => {
          if (cached?.pairingId === phone.id && phone.id === pairingId) {
            return showSnapshot(phone, cached.snapshot);
          }
        })
        .catch(() => {});
    }
  }

  function confirmMode(mode) {
    if (modes.has(mode)) confirmedMode = mode;
    modeInput.value = confirmedMode;
  }

  function showModeMessage(text) {
    modeStatus.textContent = text;
    modeStatus.hidden = !text;
  }

  async function update(phone, state) {
    if (phone.id !== pairingId || !state.paired) return;
    lastHeartbeatAt = Date.parse(state.liveChannels?.updatedAt);
    lastCheckedAt = Date.now();
    relayState = 'reachable';
    showPresence();
    filter.hidden = !state.liveChannels || !modes.has(state.alertMode);
    confirmMode(state.alertMode);
    if (!state.liveChannels) return;

    try {
      if (
        (await showSnapshot(phone, state.liveChannels)) &&
        phone.id === pairingId
      ) {
        await companionStorage.write('liveSnapshot', {
          pairingId: phone.id,
          snapshot: state.liveChannels,
        });
      }
    } catch {
      if (!live && phone.id === pairingId) {
        liveStatus.textContent = 'Could not read the desktop’s live list.';
      }
    }
  }

  return {
    setPairing,
    showAge,
    connectionUnavailable,
    update,
    confirmMode,
    showModeMessage,
    modeInput,
    setBusy: (busy) => {
      modeInput.disabled = busy;
    },
  };
})();
