import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const candidate = resolve(process.env.DFET_CANDIDATE_DIR || new URL('../../../.dfet-candidate', import.meta.url).pathname);
const coreRoot = process.env.DFET_CORE_ROOT ? resolve(process.env.DFET_CORE_ROOT) : resolve(candidate, 'packages/core');
const manifest = JSON.parse(readFileSync(resolve(coreRoot, 'assets/asset-manifest.json'), 'utf8'));
const workRoot = mkdtempSync(resolve(tmpdir(), 'dfet-eng03-browser-'));
const resultPath = resolve(candidate, 'verification/optional-browser-file-results.json');
mkdirSync(dirname(resultPath), { recursive: true });
const chromePath = process.env.HOMOMUSE_CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const synthetic = new TextEncoder().encode('synthetic');
const expectedSHA256 = createHash('sha256').update(synthetic).digest('hex');
const scenarios = [];
const externalResponses = [];
const unexpectedExternalRequests = [];
const externalRequests = [];
let failure = null;

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const stopChrome = async chrome => {
  if (chrome.exitCode !== null || chrome.signalCode !== null) return;
  chrome.kill('SIGTERM');
  await Promise.race([new Promise(resolve => chrome.once('exit', resolve)), delay(7000)]);
  if (chrome.exitCode === null && chrome.signalCode === null) {
    chrome.kill('SIGKILL');
    await Promise.race([new Promise(resolve => chrome.once('exit', resolve)), delay(3000)]);
  }
};
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const assetBytes = name => readFileSync(resolve(coreRoot, 'assets/optional/streamsaver', name));
const expectedAssetHash = name => manifest.assets.find(asset => asset.name === name).sha256;

async function getFreePort() {
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function poll(fn, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      if (!lastError && process.env.DFET_ENG03_DEBUG === '1') console.error('POLL-DIAGNOSTIC', JSON.stringify({ message: error?.message || String(error) }));
      lastError = error;
    }
    await delay(100);
  }
  throw lastError || new Error('Browser operation timed out');
}

function staticServer(definition) {
  return createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const headers = {
      'Content-Type': url.pathname.endsWith('.html') ? 'text/html; charset=utf-8' : url.pathname.endsWith('.mjs') || url.pathname.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'application/octet-stream',
      'Cache-Control': 'no-store',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Resource-Policy': 'same-origin'
    };
    if (definition.offline && url.pathname === '/mitm.html') {
      req.socket.destroy();
      return;
    }
    if (definition.missing && url.pathname === `/${definition.missing}`) {
      res.writeHead(404, headers);
      res.end('not found');
      return;
    }
    if (url.pathname === '/mitm.html' || url.pathname === '/sw.js' || url.pathname === '/lib/streamsaver.js') {
      const name = url.pathname === '/lib/streamsaver.js' ? 'StreamSaver.js' : url.pathname.slice(1);
      const bytes = assetBytes(name);
      if (definition.tamper === name) bytes[bytes.length - 1] ^= 1;
      res.writeHead(200, headers);
      res.end(bytes);
      return;
    }
    if (url.pathname === '/web-stream-writer.mjs') {
      res.writeHead(200, headers);
      res.end(readFileSync(resolve(workRoot, definition.missingModule ? 'web-stream-writer-external.mjs' : 'web-stream-writer.mjs')));
      return;
    }
    if (url.pathname === '/index.html' || url.pathname === '/') {
      res.writeHead(200, headers);
      res.end(`<!doctype html><html><body>${definition.missingModule ? '<script type="importmap">{"imports":{"streamsaver":"/missing-streamsaver.js"}}</script>' : ''}<script type="module">
        import { WebStreamWriter, BROWSER_FILE_ASSETS, fetchVerifiedAsset } from '/web-stream-writer.mjs';
        window.__run = (async () => {
          try {
            if (${JSON.stringify(definition.name)} === 'cross-origin') {
              await fetchVerifiedAsset({ url: 'http://127.0.0.1:' + location.port + '/mitm.html', expectedSha256: BROWSER_FILE_ASSETS.mitm.sha256 });
              return { unexpected: 'cross-origin request was allowed' };
            }
            const writer = new WebStreamWriter('synthetic.txt', ${synthetic.length});
            await writer.write(new TextEncoder().encode('synthetic'));
            await writer.close();
            const response = await fetch('/lib/streamsaver.js');
            const bytes = await response.arrayBuffer();
            const digest = await crypto.subtle.digest('SHA-256', bytes);
            return { success: true, librarySha256: Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('') };
          } catch (error) {
            return { success: false, message: error?.message, cause: error?.cause?.message || error?.message };
          }
        })();
      </script></body></html>`);
      return;
    }
    res.writeHead(404, headers);
    res.end('not found');
  });
}

async function runScenario(definition) {
  const server = staticServer(definition);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const origin = `http://localhost:${port}`;
  const debugPort = await getFreePort();
  const profile = resolve(workRoot, `chrome-${definition.name}`);
  mkdirSync(profile, { recursive: true });
  const chrome = spawn(chromePath, [
    '--headless=new', '--disable-gpu', '--disable-background-networking', '--disable-component-update',
    '--no-first-run', '--no-default-browser-check', '--no-proxy-server', '--no-service-autorun',
    '--password-store=basic', '--use-mock-keychain', '--remote-allow-origins=*',
    `--remote-debugging-port=${debugPort}`, `--user-data-dir=${profile}`, `${origin}/index.html`
  ], { stdio: 'ignore' });
  chrome.on('error', error => console.error('CHROME-SPAWN-DIAGNOSTIC', JSON.stringify({ scenario: definition.name, message: error.message })));
  chrome.on('exit', (code, signal) => {
    if (code !== 0 && code !== null) console.error('CHROME-EXIT-DIAGNOSTIC', JSON.stringify({ scenario: definition.name, code, signal }));
  });
  let ws;
  try {
    const target = await poll(async () => {
      const pages = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
      return pages.find(page => page.type === 'page' && page.url.startsWith(origin));
    });
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    let nextId = 0;
    const pending = new Map();
    ws.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.method === 'Network.requestWillBeSent') {
        const url = message.params.request.url;
        if (/^https?:\/\//.test(url) && !url.startsWith('http://localhost:') && !url.startsWith('http://127.0.0.1:')) unexpectedExternalRequests.push(url);
        externalRequests.push(url);
      }
      if (message.method === 'Network.responseReceived') {
        const url = message.params.response.url;
        if (/^https?:\/\//.test(url) && !url.startsWith('http://localhost:') && !url.startsWith('http://127.0.0.1:')) externalResponses.push(url);
      }
      if (message.method === 'Runtime.consoleAPICalled' || message.method === 'Runtime.exceptionThrown') {
        console.error('BROWSER-DIAGNOSTIC', JSON.stringify(message.params));
      }
      if (!message.id) return;
      const waiter = pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
    });
    const call = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async expression => {
      const response = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
      return response.result?.value;
    };
    await call('Page.enable');
    await call('Runtime.enable');
    await call('Network.enable');
    await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    if (!definition.expectFailure) {
      const downloadDir = resolve(workRoot, `download-${definition.name}`);
      mkdirSync(downloadDir, { recursive: true });
      await call('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDir });
    }
    const result = await poll(() => evaluate('window.__run'), 60000).catch(async error => {
      const page = await evaluate('({ href: location.href, body: document.body.innerText, runType: typeof window.__run })');
      console.error('PAGE-DIAGNOSTIC', JSON.stringify({ scenario: definition.name, message: error.message, page }));
      throw error;
    });
    let downloadSHA256 = null;
    if (!definition.expectFailure) {
      const downloadPath = resolve(workRoot, `download-${definition.name}/synthetic.txt`);
      await poll(() => existsSync(downloadPath));
      downloadSHA256 = sha256(readFileSync(downloadPath));
    }
    const registrations = await evaluate('navigator.serviceWorker.getRegistrations().then(items => items.length)');
    const evidence = {
      scenario: definition.name,
      result,
      serviceWorkerRegistrations: registrations,
      downloadSHA256,
      expectedSHA256: !definition.expectFailure ? expectedSHA256 : undefined,
      librarySHA256: result?.librarySha256,
      passed: definition.expectFailure
        ? result?.success === false && (!definition.expectedCause || `${result?.message || ''} ${result?.cause || ''}`.includes(definition.expectedCause))
        : result?.success === true && downloadSHA256 === expectedSHA256 && result?.librarySha256 === expectedAssetHash('StreamSaver.js')
    };
    if (!evidence.passed) throw new Error(`${definition.name} did not meet its acceptance condition: ${JSON.stringify(evidence)}`);
    scenarios.push(evidence);
  } finally {
    if (ws) ws.close();
    await stopChrome(chrome);
    await new Promise(resolve => server.close(resolve));
  }
}

try {
  await build({
    stdin: {
      contents: `export { WebStreamWriter, BROWSER_FILE_ASSETS } from ${JSON.stringify(resolve(coreRoot, 'src/stream-writer.ts'))};\nexport { fetchVerifiedAsset } from ${JSON.stringify(resolve(coreRoot, 'src/asset-integrity.js'))};`,
      resolveDir: workRoot,
      sourcefile: 'optional-browser-file-entry.ts',
      loader: 'ts'
    },
    bundle: true,
    platform: 'browser',
    format: 'esm',
    target: 'es2022',
    outfile: resolve(workRoot, 'web-stream-writer.mjs'),
    external: []
  });
  await build({
    stdin: {
      contents: `export { WebStreamWriter, BROWSER_FILE_ASSETS } from ${JSON.stringify(resolve(coreRoot, 'src/stream-writer.ts'))};\nexport { fetchVerifiedAsset } from ${JSON.stringify(resolve(coreRoot, 'src/asset-integrity.js'))};`,
      resolveDir: workRoot,
      sourcefile: 'optional-browser-file-external-entry.ts',
      loader: 'ts'
    },
    bundle: true,
    platform: 'browser',
    format: 'esm',
    target: 'es2022',
    outfile: resolve(workRoot, 'web-stream-writer-external.mjs'),
    external: ['streamsaver']
  });
  const definitions = [
    { name: 'success' },
    { name: 'missing-mitm', missing: 'mitm.html', expectFailure: true, expectedCause: 'HTTP 404' },
    { name: 'tampered-mitm', tamper: 'mitm.html', expectFailure: true, expectedCause: 'SHA-256 不匹配' },
    { name: 'tampered-sw', tamper: 'sw.js', expectFailure: true, expectedCause: 'SHA-256 不匹配' },
    { name: 'offline-mitm', offline: true, expectFailure: true },
    { name: 'cross-origin', expectFailure: true, expectedCause: '跨源' },
    { name: 'missing-streamsaver', missingModule: true, expectFailure: true, expectedCause: 'streamsaver 加载失败' }
  ];
  for (const definition of definitions) await runScenario(definition);
} catch (error) {
  failure = error?.message || String(error);
} finally {
  const result = {
    schemaVersion: 1,
    passed: !failure && scenarios.length === 7 && externalResponses.length === 0 && unexpectedExternalRequests.length === 0,
    failure,
    scenarios,
    externalResponses,
    unexpectedExternalRequests,
    externalRequests,
    workRoot,
    workRootRemoved: false
  };
  rmSync(workRoot, { recursive: true, force: true });
  result.workRootRemoved = !existsSync(workRoot);
  result.passed = result.passed && result.workRootRemoved;
  writeFileSync(resultPath, JSON.stringify(result, null, 2) + '\n', { mode: 0o600 });
  console.log(JSON.stringify(result, null, 2));
  if (!result.passed) process.exitCode = 1;
}
