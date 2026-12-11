/* global indexedDB */
const companionStorage = (() => {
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

  return {
    read: (key) =>
      transaction('readonly', (store, result) => {
        const request = store.get(key);
        request.onsuccess = () => result(request.result);
      }),
    write: (key, value) =>
      transaction('readwrite', (store) => {
        store.put(value, key);
      }),
    recordAlert: (alert) =>
      transaction('readwrite', (store, result) => {
        const pairing = store.get('pairing');
        pairing.onsuccess = () => {
          const { active, pending } = pairing.result ?? {};
          if (
            alert.pairingId !== active?.id &&
            alert.pairingId !== pending?.id
          ) {
            return;
          }

          const alerts = store.get('alerts');
          alerts.onsuccess = () => {
            const recent = alerts.result ?? [];
            if (recent.some(({ id }) => id === alert.id)) {
              return;
            }
            store.put([alert, ...recent].slice(0, 128), 'alerts');
            result(true);
          };
        };
      }),
  };
})();

function decodeBase64Url(value) {
  return Uint8Array.from(
    atob(value.replace(/-/g, '+').replace(/_/g, '/')),
    (char) => char.charCodeAt(0),
  );
}
