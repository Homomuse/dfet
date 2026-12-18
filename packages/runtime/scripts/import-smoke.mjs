import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const publicMode = process.env.DFET_IMPORT_SMOKE_PUBLIC === '1';
const resolutions = [];
registerHooks({
  resolve(specifier, context, nextResolve) {
    resolutions.push(specifier);
    return nextResolve(specifier, context);
  }
});
const require = createRequire(import.meta.url);
const readPackage = specifier => JSON.parse(readFileSync(require.resolve(`${specifier}/package.json`), 'utf8'));
const corePackage = readPackage('@dfet/core');
const runtimePackage = readPackage('@dfet/runtime');
const checks = [];
const check = (name, condition) => {
  assert.ok(condition, name);
  checks.push(name);
};
const loaded = () => resolutions.slice();
const newLoads = before => loaded().filter(entry => !before.includes(entry));
const forbiddenOptionalLoads = entries => entries.filter(entry => /streaming-player|service-v3|browser-file|experimental\.es|pq-sharekey|streamsaver|@ffmpeg|mp4box|worker-manager-xchacha20_v3|(?:^|\/)electron(?:$|\/)/.test(entry));
const relativeUrl = url => relative(process.cwd(), fileURLToPath(url));

try {
  for (const [name, pkg] of [['core', corePackage], ['runtime', runtimePackage]]) {
    check(`${name} version is 0.1.0`, pkg.version === '0.1.0');
    check(`${name} is not private`, pkg.private === false);
    check(`${name} license is MIT`, pkg.license === 'MIT');
    check(`${name} requires Node >=22.19.0`, pkg.engines?.node === '>=22.19.0');
    check(`${name} declares files`, Array.isArray(pkg.files) && pkg.files.includes('dist/'));
  }
  check('Runtime uses an exact Core version', runtimePackage.dependencies?.['@dfet/core'] === '0.1.0');
  check('Core optional dependencies are scoped', Object.keys(corePackage.optionalDependencies ?? {}).sort().join(',') === '@noble/post-quantum,streamsaver');
  for (const pkg of [corePackage, runtimePackage]) {
    for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      for (const dependency of Object.keys(pkg[section] ?? {})) {
        check(`${dependency} is not a forbidden media dependency`, !dependency.startsWith('@ffmpeg/') && dependency !== 'mp4box');
      }
    }
  }

  const publicCore = await import('@dfet/core');
  check('Core default ESM exposes HomoEncCore', typeof publicCore.HomoEncCore === 'function');
  check('Core default ESM exposes HomoEncDEK', typeof publicCore.HomoEncDEK === 'function');
  check('Core default ESM exposes encrypted-chunk codec', typeof publicCore.serializeEncryptedChunk === 'function' && typeof publicCore.deserializeEncryptedChunk === 'function');
  for (const symbol of ['HomoEncFile', 'deriveShareKey', 'deriveShareKeyV3', 'pqEncapsulate']) {
    check(`Core default does not expose ${symbol}`, !Object.hasOwn(publicCore, symbol));
  }
  if (publicMode) {
    for (const symbol of ['StreamingDecryptionPlayer', 'HomoEncServiceV3', 'HomoEncService']) {
      check(`Public Core default does not expose ${symbol}`, !Object.hasOwn(publicCore, symbol));
    }
  } else {
    check('Private Core preserves HomoEncServiceV3', typeof publicCore.HomoEncServiceV3 === 'function');
    check('Private Core preserves StreamingDecryptionPlayer', typeof publicCore.StreamingDecryptionPlayer === 'function');
  }
  const publicRuntime = await import('@dfet/runtime');
  check('Runtime default ESM exposes P2PClient', typeof publicRuntime.P2PClient === 'function');
  check('Runtime default ESM exposes ShareLinkGenerator', typeof publicRuntime.ShareLinkGenerator === 'function');
  check('Runtime default does not expose Headless Open', !Object.hasOwn(publicRuntime, 'headlessOpen'));

  const runtimeBrowserUrl = import.meta.resolve('@dfet/runtime');
  const runtimeBrowserBytes = readFileSync(fileURLToPath(runtimeBrowserUrl), 'utf8');
  check('Runtime browser artifact has no Node builtin import', !/(?:from\s*|import\s*\(\s*|require\s*\(\s*)['"]node:/.test(runtimeBrowserBytes));

  const beforeNode = loaded();
  const nodeEntry = await import('@dfet/core/node');
  const nodeCore = new nodeEntry.HomoEncCore();
  await nodeCore.initialize();
  const plaintext = new TextEncoder().encode('synthetic import smoke');
  const key = new Uint8Array(32).fill(7);
  const nonce = new Uint8Array(24).fill(9);
  const encrypted = await nodeCore.encrypt(plaintext, key, nonce);
  assert.deepEqual(await nodeCore.decrypt(encrypted, key, nonce), plaintext);
  encrypted[encrypted.length - 1] ^= 1;
  await assert.rejects(nodeCore.decrypt(encrypted, key, nonce));
  checks.push('Core Node performs local-sodium round trip and tamper rejection');
  check('Core Node adds no optional, media, or Worker modules', forbiddenOptionalLoads(newLoads(beforeNode)).length === 0);

  const beforeHeadless = loaded();
  const headless = await import('@dfet/runtime/headless');
  check('Runtime Headless exposes headlessOpen', typeof headless.headlessOpen === 'function');
  check('Runtime Headless adds no optional, media, or Worker modules', forbiddenOptionalLoads(newLoads(beforeHeadless)).length === 0);
  const beforeOptional = loaded();

  const browserFile = await import('@dfet/core/browser-file');
  check('OPTIONAL browser-file exposes HomoEncFile only on explicit import', typeof browserFile.HomoEncFile === 'function');
  check('OPTIONAL browser-file exposes HomoEncServiceV3 only on explicit import', typeof browserFile.HomoEncServiceV3 === 'function');
  const experimental = await import('@dfet/core/experimental');
  check('EXPERIMENTAL PQ is reachable only on explicit import', typeof experimental.deriveShareKey === 'function' && typeof experimental.pqEncapsulate === 'function');
  check('Explicit optional and experimental entries have real dist files', existsSync(fileURLToPath(import.meta.resolve('@dfet/core/browser-file'))) && existsSync(fileURLToPath(import.meta.resolve('@dfet/core/experimental'))));
  check('Headless entry resolves to a real dist file', existsSync(fileURLToPath(import.meta.resolve('@dfet/runtime/headless'))));

  const explicitLoads = newLoads(beforeOptional);
  check('OPTIONAL browser-file loads only after explicit entry selection', explicitLoads.some(entry => entry === '@dfet/core/browser-file' || entry.endsWith('/browser-file.es.js')));
  check('EXPERIMENTAL PQ loads only after explicit entry selection', explicitLoads.some(entry => entry === '@dfet/core/experimental' || entry.endsWith('/experimental.es.js')));

  console.log(JSON.stringify({
    passed: true,
    publicMode,
    checks,
    artifacts: {
      coreDefault: relativeUrl(import.meta.resolve('@dfet/core')),
      coreNode: relativeUrl(import.meta.resolve('@dfet/core/node')),
      coreBrowserFile: relativeUrl(import.meta.resolve('@dfet/core/browser-file')),
      coreExperimental: relativeUrl(import.meta.resolve('@dfet/core/experimental')),
      runtimeDefault: relativeUrl(runtimeBrowserUrl),
      runtimeHeadless: relativeUrl(import.meta.resolve('@dfet/runtime/headless'))
    }
  }, null, 2));
} catch (error) {
  console.error(JSON.stringify({ passed: false, checks, message: String(error?.message ?? error).replace(/\/(?:Users|home)\/[^\s:'")]+/g, '<absolute-path>') }, null, 2));
  process.exitCode = 1;
}
