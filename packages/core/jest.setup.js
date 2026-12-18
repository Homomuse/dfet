const sodium = require('libsodium-wrappers-sumo');
const nodeCrypto = require('crypto');
const fs = require('fs');
const path = require('path');

function exactArrayBuffer(buffer) {
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
}

// 初始化libsodium
beforeAll(async () => {
  await sodium.ready;
  global.sodium = sodium;
});

const testCrypto = {
  getRandomValues: function(buffer) {
    return nodeCrypto.randomFillSync(buffer);
  },
  subtle: {
    digest: async (_algorithm, data) => {
      const hash = nodeCrypto.createHash('sha256').update(Buffer.from(data)).digest();
      return exactArrayBuffer(hash);
    }
  }
};
Object.defineProperty(globalThis, 'crypto', { value: testCrypto, configurable: true, writable: true });
Object.defineProperty(window, 'crypto', { value: testCrypto, configurable: true, writable: true });

const sodiumAssetRoot = ['src/assets', 'assets']
  .map(relative => path.join(__dirname, relative))
  .find(candidate => fs.existsSync(candidate));
if (!sodiumAssetRoot) throw new Error('Core public assets are missing');

global.fetch = async (url) => {
  const resolved = new URL(url, window.location.href);
  if (resolved.origin !== window.location.origin || resolved.pathname !== '/lib/sodium.js') {
    return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
  }
  const bytes = fs.readFileSync(path.join(sodiumAssetRoot, 'lib', 'sodium.js'));
  return { ok: true, status: 200, arrayBuffer: async () => exactArrayBuffer(bytes) };
};

let blobUrlSequence = 0;
URL.createObjectURL = () => `blob:jest-${++blobUrlSequence}`;
URL.revokeObjectURL = () => {};
const originalAppendChild = document.head.appendChild;
document.head.appendChild = function(script) {
  if (script.src.startsWith('blob:')) {
    global.sodium = sodium;
    setTimeout(() => script.onload?.(), 0);
    return script;
  }
  return originalAppendChild.call(this, script);
};

// 模拟Blob API
global.Blob = class Blob {
  constructor(bits, options = {}) {
    this._bits = bits;
    this.type = options.type || '';
    this._size = bits.reduce((acc, bit) => acc + (bit.length || bit.size || 0), 0);
  }

  get size() {
    return this._size;
  }

  async arrayBuffer() {
    const buffers = await Promise.all(
      this._bits.map(bit => bit instanceof Uint8Array ? bit : bit.arrayBuffer())
    );
    const totalLength = buffers.reduce((acc, buf) => acc + buf.byteLength, 0);
    const result = new Uint8Array(totalLength);
    let offset = 0;
    for (const buffer of buffers) {
      result.set(new Uint8Array(buffer), offset);
      offset += buffer.byteLength;
    }
    return result.buffer;
  }

  slice(start, end) {
    const slicedBits = this._bits.map(bit => {
      if (bit instanceof Uint8Array) {
        return bit.slice(start, end);
      }
      return bit;
    });
    return new Blob(slicedBits, { type: this.type });
  }
};

// 模拟File API
global.File = class File extends Blob {
  constructor(bits, name, options = {}) {
    super(bits, options);
    this.name = name;
  }
};

// 添加全局 BigInt 序列化支持
if (typeof BigInt !== 'undefined') {
  BigInt.prototype.toJSON = function() {
    return this.toString();
  };
}

// 添加 Jest 序列化器
expect.addSnapshotSerializer({
  test: (val) => typeof val === 'bigint',
  print: (val) => `BigInt("${val.toString()}")`,
});

// jsdom 缺 TextEncoder/TextDecoder（pq-sharekey-v3 与 homokey 需要）。
// 注意：Node util.TextEncoder 产出的是 Node realm 的 Uint8Array，
// 通不过 sandbox 内 libsodium 的 instanceof 校验——必须用 sandbox realm 的
// Uint8Array 重新包装（与 compat/compat-helpers.ts 的 utf8Bytes 同理）。
const { TextEncoder: NodeTextEncoder, TextDecoder: NodeTextDecoder } = require('util');
if (typeof global.TextEncoder === 'undefined') {
  global.TextEncoder = class TextEncoder {
    encode(text) {
      const nodeBytes = new NodeTextEncoder().encode(text);
      const wrapped = new Uint8Array(nodeBytes.length);
      wrapped.set(nodeBytes);
      return wrapped;
    }
    encodeInto(text, dest) {
      const src = this.encode(text);
      const len = Math.min(src.length, dest.length);
      dest.set(src.subarray(0, len));
      return { read: text.length, written: len };
    }
  };
}
if (typeof global.TextDecoder === 'undefined') {
  global.TextDecoder = NodeTextDecoder;
}