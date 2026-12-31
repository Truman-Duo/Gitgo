import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {selectRuntime, supportedVersion, probeRuntime, assertRuntimeSecurity} from './runtime.mjs';

test('minimum versions, malformed and prerelease versions', () => {
  assert.equal(supportedVersion('node', 'v22.23.4'), true);
  assert.equal(supportedVersion('node', '21.9.0'), false);
  assert.equal(supportedVersion('bun', '1.4.4'), true);
  assert.equal(supportedVersion('bun', '1.2.99'), false);
  assert.equal(supportedVersion('node', '22.0.0-rc1'), false);
  assert.equal(supportedVersion('node', 'garbage'), false);
});

test('each Node line rejects vulnerable versions and unreviewed lines', () => {
  for (const version of ['22.0.0', '22.23.3', '24.15.0', '24.22.0', '26.12.0', '23.99.0', '25.99.0', '27.0.0', '24.22.1.1', '24.22.1-rc.1']) {
    assert.equal(supportedVersion('node', version), false, version);
  }
  for (const version of ['22.23.4', '22.24.0', '24.22.1', '24.23.0', '26.12.1']) assert.equal(supportedVersion('node', version), true, version);
  for (const version of ['1.3.14', '1.4.2', '1.4.3', '1.4.4-canary']) assert.equal(supportedVersion('bun', version), false);
  assert.throws(() => assertRuntimeSecurity({node: '24.15.0'}), /security|requires/i);
  assert.throws(() => assertRuntimeSecurity({bun: '1.4.2', node: '24.22.1'}), /Bun/);
  assert.doesNotThrow(() => assertRuntimeSecurity({bun: '1.4.4', node: '24.15.0'}));
});
test('Bun is preferred; failed probes fall back to Node; explicit overrides fail closed', () => {
  const probe = (runtime, executable) => ({runtime, executable, available: runtime === 'node', reason: 'probe failed'});
  assert.equal(selectRuntime('auto', {}, probe).selected.runtime, 'node');
  assert.equal(selectRuntime('auto', {}, (runtime, executable) => ({runtime, executable, available: true})).selected.runtime, 'bun');
  assert.equal(selectRuntime('node', {GITGO_NODE: '/custom/node'}, probe).selected.executable, '/custom/node');
  assert.throws(() => selectRuntime('bun', {}, probe), /probe failed/);
  assert.throws(() => selectRuntime('other'), /Invalid runtime/);
});
test('Windows source auto prefers verified Node, with Bun fallback and strict overrides', () => {
  const both = (runtime, executable) => ({runtime, executable, available: true});
  const onlyBun = (runtime, executable) => ({...both(runtime, executable), available: runtime === 'bun', reason: 'unsupported'});
  const env = {GITGO_NODE: '/custom/node', GITGO_BUN: '/custom/bun'};
  const auto = selectRuntime('auto', env, both, false, true);
  assert.deepEqual(auto.probes, [both('node', env.GITGO_NODE)]);
  assert.equal(selectRuntime('auto', env, onlyBun, false, true).selected.executable, env.GITGO_BUN);
  assert.equal(selectRuntime('bun', env, both, false, true).selected.runtime, 'bun');
  assert.throws(() => selectRuntime('node', env, onlyBun, false, true), /unsupported/);
  assert.deepEqual(selectRuntime('auto', env, both, true, true).probes.map(p => p.runtime), ['node', 'bun']);
});
// Windows/Bun may spend additional time reaping each synchronous child even
// after it has returned valid output. Keep the per-probe production deadline
// and every availability assertion; budget this test for all four probes.
test('real executable probes verify identity, raw mode and split UTF-8', {timeout: process.platform === 'win32' ? 60000 : 20000}, () => {
  const node = probeRuntime('node', process.env.GITGO_NODE || 'node');
  const bun = probeRuntime('bun', process.env.GITGO_BUN || 'bun');
  assert.equal(node.available, true, JSON.stringify(node));
  assert.equal(bun.available, true, JSON.stringify(bun));
  assert.equal(probeRuntime('bun', process.env.GITGO_NODE || 'node').available, false);
  assert.equal(probeRuntime('node', '/nonexistent/gitgo-runtime').available, false);
});

test('Node companion opens shipped bundles without source build tools and rejects a stale source tree', {timeout: 60000}, () => {
  const stage = mkdtempSync(join(tmpdir(), 'gitgo-companion-'));
  try {
    const root = join(stage, 'dashboard');
    const scripts = join(root, 'scripts');
    const dist = join(root, 'dist');
    mkdirSync(scripts, {recursive: true});
    mkdirSync(dist);
    writeFileSync(join(stage, 'product.json'), '{"product_id":"gitgo-terminal"}');
    for (const name of ['launch.mjs', 'runtime.mjs']) {
      copyFileSync(new URL(name, import.meta.url), join(scripts, name));
    }
    const node = process.versions.bun ? process.env.GITGO_NODE || 'node' : process.execPath;
    const run = (...args) => spawnSync(node, [join(scripts, 'launch.mjs'), '--runtime', 'node', ...args], {
      cwd: stage, encoding: 'utf8', timeout: 15000,
      env: {...process.env, GITGO_INSTALL_ROOT: stage, GITGO_NODE: node, GITGO_BUN: join(stage, 'no-bun')},
    });
    writeFileSync(join(dist, 'cli.js'), 'console.log("shipped", process.argv[2])');
    const cli = run('--attached');
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(cli.stdout.trim(), 'shipped --attached');
    const missing = run('--entry', 'trace');
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /bundle missing/i);
    assert.doesNotMatch(missing.stderr, /rebuild/i);
    // A product marker or environment override must never defeat source freshness.
    copyFileSync(new URL('build-state.mjs', import.meta.url), join(scripts, 'build-state.mjs'));
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src/main.tsx'), 'changed');
    const stale = run();
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /source changed/i);
    assert.equal(stale.stdout, '');
  } finally {
    rmSync(stage, {recursive: true, force: true});
  }
});
