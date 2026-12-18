import { fetchVerifiedAsset } from './asset-integrity.js';

export const LIBSODIUM_ASSET = Object.freeze({
  url: '/lib/sodium.js',
  sha256: 'f7c7ff500e6aa4ad3a9a110a7986627172aef90c6cf9a6b6507a8e3ebb19b686'
});

let sodiumInstance = null;
let initializationPromise = null;

export async function loadLibsodium(options = {}) {
  if (sodiumInstance) return sodiumInstance;
  if (!initializationPromise) {
    initializationPromise = initialize(options).catch(error => {
      initializationPromise = null;
      throw error;
    });
  }
  return initializationPromise;
}

async function initialize(options) {
  if (options.scriptUrls !== undefined) {
    throw new Error('scriptUrls 已停用：运行资产必须使用固定来源和 SHA-256');
  }
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    throw new Error('浏览器 libsodium 加载器需要 window 和 document；Node 请使用 Node 入口');
  }

  const asset = await fetchVerifiedAsset({
    url: options.scriptUrl || LIBSODIUM_ASSET.url,
    expectedSha256: LIBSODIUM_ASSET.sha256
  });
  const objectUrl = URL.createObjectURL(new Blob([asset.bytes], { type: 'application/javascript' }));
  const previousSodium = window.sodium;
  try {
    delete window.sodium;
    await appendScript(objectUrl);
    const sodium = await waitForSodiumReady();
    if (!sodium) {
      throw new Error('libsodium 资产已校验，但未在限定时间内就绪');
    }
    sodiumInstance = sodium;
    return sodiumInstance;
  } finally {
    URL.revokeObjectURL(objectUrl);
    if (!sodiumInstance && previousSodium !== undefined) {
      window.sodium = previousSodium;
    }
  }
}

function appendScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    script.onload = resolve;
    script.onerror = () => reject(new Error('已校验的 libsodium 脚本执行失败'));
    document.head.appendChild(script);
  });
}

async function waitForSodiumReady() {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (window.sodium) {
      await window.sodium.ready;
      return window.sodium;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return null;
}
