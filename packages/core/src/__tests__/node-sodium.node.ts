import {
  HomoEncCore,
  HomoEncDEK,
  hashToGroup,
  blind,
  unblind,
  finalizeKey
} from '../node';

describe('Core Node sodium 入口', () => {
  it('不注入浏览器全局变量，使用本地 sodium 完成真实 XChaCha20-Poly1305 往返与篡改拒绝', async () => {
    expect(typeof window).toBe('undefined');
    expect(typeof document).toBe('undefined');
    expect(typeof Worker).toBe('undefined');

    const core = new HomoEncCore();
    await core.initialize();
    const plaintext = new TextEncoder().encode('synthetic node sodium round trip');
    const key = new Uint8Array(32).fill(7);
    const nonce = new Uint8Array(24).fill(9);
    const encrypted = await core.encrypt(plaintext, key, nonce);
    const decrypted = await core.decrypt(encrypted, key, nonce);
    expect(decrypted).toEqual(plaintext);

    const tampered = encrypted.slice();
    tampered[tampered.length - 1]! ^= 1;
    await expect(core.decrypt(tampered, key, nonce)).rejects.toThrow();
  });

  it('DEK 解封与 Ristretto255 OPRF 数学在 Node 路径执行', async () => {
    const core = new HomoEncCore();
    await core.initialize();
    const sodium = core.getSodiumInstance();
    const dek = new Uint8Array(32).fill(11);
    const shareKey = 'synthetic-node-share-key';
    const encryptedDEK = await new HomoEncDEK(core).encryptDEK(dek, shareKey);
    const recovered = await new HomoEncDEK(core).decryptDEK(encryptedDEK, shareKey);
    expect(recovered).toEqual(dek);
    await expect(new HomoEncDEK(core).decryptDEK(encryptedDEK, 'wrong-key')).rejects.toThrow();

    const seed = 'synthetic-node-oprf-seed';
    const input = await hashToGroup(seed);
    const { blindedElement, blindScalar } = await blind(input);
    const serverScalar = sodium.crypto_core_ristretto255_scalar_random();
    const evaluated = sodium.crypto_scalarmult_ristretto255(serverScalar, blindedElement);
    const unblinded = await unblind(evaluated, blindScalar);
    const actual = await finalizeKey(seed, unblinded);
    const expectedPoint = sodium.crypto_scalarmult_ristretto255(serverScalar, input);
    const expected = await finalizeKey(seed, expectedPoint);
    expect(actual).toEqual(expected);
  });
});
