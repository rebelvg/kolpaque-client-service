/* global companionStorage, decodeBase64Url */
const companionLiveView = (() => {
  const liveSection = document.querySelector('#live-channels');
  const liveStatus = document.querySelector('#live-status');
  const list = document.querySelector('#live-list');
  const settings = document.querySelector('#phone-alerts');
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
  let confirmedMode = 'desktop';

  function showAge() {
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
      Date.now() - live.updatedAt > 90_000
        ? `May be stale. Updated ${time}.`
        : `Updated ${time}.`;
    const status = `${text} ${age}`;
    if (liveStatus.textContent !== status) liveStatus.textContent = status;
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
    const rows = value.channels.map((channel) => {
      const row = document.createElement('li');
      const name = document.createElement('span');
      const detail = document.createElement('small');
      const service = channel.service.startsWith('youtube-')
        ? 'YouTube'
        : (serviceNames[channel.service] ?? '');
      name.textContent = channel.name;
      detail.textContent = [service, channel.pinned ? 'Pinned' : '']
        .filter(Boolean)
        .join(' · ');
      row.append(name, detail);
      return row;
    });
    live = { ...value, updatedAt };
    list.replaceChildren(...rows);
    list.hidden = rows.length === 0;
    showAge();
    return true;
  }

  function setPairing(phone) {
    if (pairingId === phone?.id) return;
    pairingId = phone?.id;
    live = undefined;
    confirmedMode = 'desktop';
    list.replaceChildren();
    list.hidden = true;
    settings.hidden = true;
    showModeMessage('');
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
    settings.hidden = !state.liveChannels || !modes.has(state.alertMode);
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
    update,
    confirmMode,
    showModeMessage,
    modeInput,
    setBusy: (busy) => {
      modeInput.disabled = busy;
    },
  };
})();
