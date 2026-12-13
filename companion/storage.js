/* global indexedDB */
const companionStorage = (() => {
  const alertHistoryWindow = 24 * 60 * 60 * 1000;
  let database;

  function open() {
    if (!database) {
      database = new Promise((resolve, reject) => {
        const request = indexedDB.open('kolpaque-companion', 1);
        request.onupgradeneeded = () =>
          request.result.createObjectStore('state');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    }
    return database;
  }

  async function transaction(mode, run) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction('state', mode);
      let result;
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = () => reject(transaction.error);
      run(transaction.objectStore('state'), (value) => {
        result = value;
      });
    });
  }

  const read = (key) =>
    transaction('readonly', (store, result) => {
      const request = store.get(key);
      request.onsuccess = () => result(request.result);
    });
  const write = (key, value) =>
    transaction('readwrite', (store) => {
      store.put(value, key);
    });

  function updateAlertHistory(alert) {
    return transaction('readwrite', (store, result) => {
      const pairing = store.get('pairing');
      pairing.onsuccess = () => {
        const { active, pending } = pairing.result ?? {};
        const matchesPairing = ({ pairingId }) =>
          Boolean(pairingId) &&
          (pairingId === active?.id || pairingId === pending?.id);
        if (alert && !matchesPairing(alert)) {
          result(false);
          return;
        }

        const alerts = store.get('alerts');
        alerts.onsuccess = () => {
          const previous = alerts.result ?? [];
          const now = Date.now();
          const recent = previous.filter((entry) => {
            const time = entry.receivedAt ?? entry.time;
            return (
              matchesPairing(entry) &&
              time >= now - alertHistoryWindow &&
              time <= now
            );
          });
          const added = Boolean(
            alert && !recent.some(({ id }) => id === alert.id),
          );
          if (added) recent.unshift({ ...alert, receivedAt: now });
          if (added || previous.length !== recent.length)
            store.put(recent, 'alerts');
          result(alert ? added : recent);
        };
      };
    });
  }

  return {
    read,
    write,
    readShowChannelNames: async (pairingId) => {
      const preference = await read('notificationPreview');
      return !(
        preference?.pairingId === pairingId && preference?.enabled === false
      );
    },
    writeShowChannelNames: (pairingId, enabled) =>
      write('notificationPreview', { pairingId, enabled }),
    recordAlert: (alert) => updateAlertHistory(alert),
    readRecentAlerts: () => updateAlertHistory(),
  };
})();

function decodeBase64Url(value) {
  return Uint8Array.from(
    atob(value.replace(/-/g, '+').replace(/_/g, '/')),
    (char) => char.charCodeAt(0),
  );
}
