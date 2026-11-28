// Wrapper for IndexedDB to bypass localStorage limits and ensure persistent Code IDE saves

const IDE_DB_NAME = 'HTRE_CodeIDE_DB';
const IDE_DB_VERSION = 1;
const IDE_STORE_DATA = 'ide_data';
const IDE_STORE_SETTINGS = 'ide_settings';

const ideDbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(IDE_DB_NAME, IDE_DB_VERSION);

    request.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(IDE_STORE_DATA)) db.createObjectStore(IDE_STORE_DATA);
        if (!db.objectStoreNames.contains(IDE_STORE_SETTINGS)) db.createObjectStore(IDE_STORE_SETTINGS);
    };

    request.onsuccess = (e) => resolve(e.target.result);
    request.onerror = (e) => reject(e.target.error);
});

async function ideDbGet(storeName, key) {
    const db = await ideDbPromise;
    return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const store = tx.objectStore(storeName);
        const request = store.get(key);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

async function ideDbSet(storeName, key, value) {
    const db = await ideDbPromise;
    return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        const store = tx.objectStore(storeName);
        const request = store.put(value, key);
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error);
    });
}
