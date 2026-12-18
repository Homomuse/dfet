import { createHash } from 'node:crypto';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { headlessOpen } from './headless-open';
import { HeadlessOpenError, sanitizeErrorMessage } from './errors';
import type { HeadlessOpenCapability } from './capability';

const startedAt = Date.now();
const outputPath = process.env.DFET_HEADLESS_OUTPUT;
const scenario = process.env.DFET_HEADLESS_CASE ?? 'success';
let secrets: string[] = [];

try {
  const capabilityPath = requiredEnv('DFET_HEADLESS_CAPABILITY');
  const expectedPath = requiredEnv('DFET_HEADLESS_EXPECTED');
  if (!['success', 'wrong-seed', 'tampered-ciphertext', 'owner-offline'].includes(scenario)) {
    throw new Error('DFET_HEADLESS_CASE 仅支持 success、wrong-seed、tampered-ciphertext、owner-offline');
  }
  await assertPrivateFile(capabilityPath);
  const capability = JSON.parse(await readFile(capabilityPath, 'utf8')) as HeadlessOpenCapability;
  secrets = [capability.shareToken, capability.shareSeed, capability.identityToken]
    .filter((value): value is string => typeof value === 'string' && value.length > 0);
  const expected = JSON.parse(await readFile(expectedPath, 'utf8')) as {
    plaintextSHA256: string;
    plaintextBytes?: number;
  };
  if (scenario === 'wrong-seed') capability.shareSeed = `${capability.shareSeed}_wrong`;

  const result = await headlessOpen(capability, {
    expectedPlaintextSHA256: expected.plaintextSHA256
  });
  const actualSHA256 = createHash('sha256').update(result.bytes).digest('hex');
  if (actualSHA256 !== expected.plaintextSHA256 || result.bytes.length !== result.evidence.plaintextBytes) {
    throw new Error('Consumer 独立哈希复核失败');
  }
  if (expected.plaintextBytes !== undefined && result.bytes.length !== expected.plaintextBytes) {
    throw new Error('Consumer 字节长度复核失败');
  }
  const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(result.bytes));
  if (parsed?.synthetic !== true || parsed?.fixtureVersion !== 1) {
    throw new Error('解密结果不是约定的合成 fixture');
  }

  await emit({
    success: true,
    scenario,
    metadata: result.metadata,
    evidence: result.evidence,
    independentVerification: {
      plaintextSHA256: actualSHA256,
      plaintextBytes: result.bytes.length,
      syntheticFixture: true
    },
    durationMs: Date.now() - startedAt
  });
} catch (error) {
  const headlessError = error instanceof HeadlessOpenError ? error : null;
  const message = sanitizeErrorMessage(
    error instanceof Error ? error.message : String(error),
    secrets
  );
  await emit({
    success: false,
    scenario,
    stage: headlessError?.stage ?? 'unknown',
    code: headlessError?.code ?? 'UNEXPECTED_ERROR',
    status: headlessError?.status,
    message,
    cause: headlessError?.cause?.message,
    cleanupCause: headlessError?.cleanupCause?.message,
    completedStages: headlessError?.completedStages ?? [],
    durationMs: Date.now() - startedAt
  });
  process.exitCode = 1;
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} 必须指向本地配置文件`);
  return value;
}

async function assertPrivateFile(path: string): Promise<void> {
  const info = await stat(path);
  if (!info.isFile() || (info.mode & 0o077) !== 0) {
    throw new Error('Capability 文件必须是仅所有者可读写的普通文件（建议 0600）');
  }
}

async function emit(payload: Record<string, unknown>): Promise<void> {
  const serialized = JSON.stringify(payload, null, 2);
  if (outputPath) await writeFile(outputPath, serialized + '\n', { mode: 0o600 });
  process.stdout.write(serialized + '\n');
}
