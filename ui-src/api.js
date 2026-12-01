// Bridge to the module backend (window.vice is injected by Vice's module preload).

export const inVice = typeof window !== 'undefined' && !!window.vice;

let toastFn = () => {};
export function setToast(fn) {
  toastFn = fn;
}
export function toast(text, bad = false) {
  toastFn(text, bad);
}

export async function api(method, ...args) {
  try {
    return await window.vice.invoke('api', method, ...args);
  } catch (err) {
    const msg = String((err && err.message) || err).replace(/^Error invoking remote method 'api': (Error: )?/, '');
    toast(msg, true);
    throw new Error(msg);
  }
}

export function on(channel, cb) {
  if (!inVice) return () => {};
  return window.vice.on(channel, cb) || (() => {});
}

// Image assets arrive as data: URLs; cache them per workspace + path.
const assetCache = new Map();
export function assetUrl(workspaceId, rel) {
  const key = `${workspaceId}\n${rel}`;
  if (!assetCache.has(key)) {
    assetCache.set(
      key,
      api('asset', workspaceId, rel).catch(() => {
        assetCache.delete(key);
        return null;
      })
    );
  }
  return assetCache.get(key);
}

/** Blob / File -> { base64, ext, width, height } */
export function readImage(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onerror = () => reject(r.error);
    r.onload = () => {
      const dataUrl = String(r.result);
      const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
      const ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg').replace('svg+xml', 'svg');
      const img = new Image();
      img.onload = () => resolve({ base64, ext, width: img.naturalWidth, height: img.naturalHeight });
      img.onerror = () => resolve({ base64, ext, width: 360, height: 220 });
      img.src = dataUrl;
    };
    r.readAsDataURL(file);
  });
}
