function postWorkerMessage(type, data) {
  self.postMessage({ type, data });
}

function postWorkerError(error) {
  self.postMessage({ type: 'ERROR', error });
}

const workerInitialization = (async () => {
  if (!self.sodium) {
    throw new Error('libsodium is missing from the verified worker asset');
  }
  await self.sodium.ready;
  for (const method of [
    'crypto_aead_xchacha20poly1305_ietf_encrypt',
    'crypto_aead_xchacha20poly1305_ietf_decrypt',
    'randombytes_buf'
  ]) {
    if (typeof self.sodium[method] !== 'function') {
      throw new Error(`libsodium method is unavailable: ${method}`);
    }
  }
  postWorkerMessage('INITIALIZE', { success: true, isSecureImplementation: true });
})().catch(error => {
  postWorkerError(`初始化失败: ${error instanceof Error ? error.message : String(error)}`);
  throw error;
});

self.onmessage = async event => {
  try {
    await workerInitialization;
    const message = event.data;
    switch (message.type) {
      case 'ENCRYPT_CHUNK': {
        const { data, key, nonce, chunkIndex } = message.data;
        if (!(data instanceof ArrayBuffer)) throw new Error('数据必须是ArrayBuffer');
        const ciphertext = self.sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
          new Uint8Array(data),
          null,
          null,
          new Uint8Array(nonce),
          new Uint8Array(key)
        );
        postWorkerMessage('COMPLETE', {
          chunkIndex,
          ciphertext: ciphertext.slice().buffer,
          nonce: new Uint8Array(nonce).slice().buffer
        });
        break;
      }
      case 'DECRYPT_CHUNK': {
        const { ciphertext, key, nonce, chunkIndex } = message.data;
        if (!(ciphertext instanceof ArrayBuffer)) throw new Error('密文必须是ArrayBuffer');
        const decrypted = self.sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
          null,
          new Uint8Array(ciphertext),
          null,
          new Uint8Array(nonce),
          new Uint8Array(key)
        );
        postWorkerMessage('COMPLETE', {
          chunkIndex,
          data: decrypted.slice().buffer
        });
        break;
      }
      case 'CALCULATE_HMAC': {
        const { data, key } = message.data;
        if (!(data instanceof ArrayBuffer)) throw new Error('数据必须是ArrayBuffer');
        const hmac = self.sodium.crypto_auth(new Uint8Array(data), new Uint8Array(key));
        postWorkerMessage('COMPLETE', { hmac: hmac.buffer });
        break;
      }
      case 'TERMINATE':
        postWorkerMessage('TERMINATE', { success: true });
        break;
      default:
        postWorkerError(`未知消息类型: ${message.type}`);
    }
  } catch (error) {
    postWorkerError(`处理消息出错: ${error instanceof Error ? error.message : String(error)}`);
  }
};
