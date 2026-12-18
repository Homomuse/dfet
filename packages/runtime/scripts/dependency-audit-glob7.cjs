'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const glob = require('glob');

const candidate = path.resolve(process.env.DFET_CANDIDATE_DIR || path.resolve(__dirname, '../../..'));
const output = path.join(candidate, 'verification', 'glob7-reachability.json');
const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dfet-wp5-glob7-'));
const results = [];

function find(ignore, directory, absolute) {
  return new Promise((resolve, reject) => {
    glob('*', { cwd: directory, root: directory, ignore: [ignore], absolute, nodir: true }, (error, matches) => {
      if (error) reject(error);
      else resolve(matches.map(match => path.basename(match)).sort());
    });
  });
}

(async () => {
  const report = { schemaVersion: 1, advisoryId: 'GHSA-c6wh-w8c3-cv3g', passed: false };
  try {
    for (const name of ['root plain', 'root{7,8}']) {
      const directory = path.join(workRoot, name);
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, 'keep.txt'), 'synthetic\n', { mode: 0o600 });
      fs.writeFileSync(path.join(directory, 'skip.log'), 'synthetic\n', { mode: 0o600 });
      const absoluteMatches = await find(path.join(directory, 'skip.log'), directory, true);
      const relativeMatches = await find('**/skip.log', directory, false);
      results.push({
        scenario: name.includes('{') ? 'brace-containing-root' : 'plain-root-control',
        absoluteMatches,
        relativeMatches,
        absoluteIgnoreExcluded: !absoluteMatches.includes('skip.log'),
        relativeIgnoreExcluded: !relativeMatches.includes('skip.log')
      });
    }
    const plain = results.find(result => result.scenario === 'plain-root-control');
    const braces = results.find(result => result.scenario === 'brace-containing-root');
    Object.assign(report, {
      package: 'glob',
      version: require('glob/package.json').version,
      plainRootControlPassed: plain.absoluteIgnoreExcluded,
      conditionalFindingReproduced: !braces.absoluteIgnoreExcluded,
      relativeIgnoreMitigationConfirmed: results.every(result => result.relativeIgnoreExcluded),
      results
    });
    report.passed = report.version === '7.2.3' && report.plainRootControlPassed && report.conditionalFindingReproduced && report.relativeIgnoreMitigationConfirmed;
  } catch {
    report.errorCategory = 'GLOB7_REPRODUCTION_ERROR';
  } finally {
    fs.rmSync(workRoot, { recursive: true, force: true });
    report.workRootRemoved = !fs.existsSync(workRoot);
    report.passed = report.passed && report.workRootRemoved;
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
    process.stdout.write(`${JSON.stringify(report)}\n`);
    if (!report.passed) process.exitCode = 1;
  }
})();
