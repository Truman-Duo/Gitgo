import {spawn, spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {selectRuntime, probeRuntime, probeLaunchRuntime, startupMark} from './runtime.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
function option(name, fallback) {
  const index = args.indexOf(name);
  if (index < 0) return fallback;
  if (!args[index + 1] || args[index + 1].startsWith('--')) throw new Error(`${name} requires a value`);
  return args.splice(index, 2)[1];
}
try {
  startupMark('launcher.entry');
  const preference = option('--runtime', process.env.GITGO_DASHBOARD_RUNTIME || 'auto');
  const entry = option('--entry', 'cli');
  if (!['cli', 'trace'].includes(entry)) throw new Error('--entry must be cli or trace');
  const diagnostics = args.includes('--runtime-diagnostics');
  // The source BAT already tried Node before falling back to a Bun bootstrap.
  // Explicit --runtime still wins. Installed companions keep their own policy.
  const preferNode = process.platform === 'win32' && existsSync(resolve(root, 'src/main.tsx'))
    && !(process.env.GITGO_BOOTSTRAP && process.versions.bun);
  const {selected, probes} = selectRuntime(preference, process.env, diagnostics ? probeRuntime : probeLaunchRuntime, diagnostics, preferNode);
  startupMark(`launcher.selected.${selected.runtime}`);
  const diagnostic = {
    selected, probes, stdinTTY: !!process.stdin.isTTY, stdoutTTY: !!process.stdout.isTTY,
    terminal: process.env.TERM || '',
    keyboard: 'Ctrl/Cmd delivery depends on the terminal; the probe cannot detect intercepted shortcuts',
  };
  if (diagnostics) {
    console.log(JSON.stringify(diagnostic, null, 2));
  } else {
    const bundle = resolve(root, 'dist', `${entry}.js`);
    // Release companions ship the compiled bundles and these two launcher
    // scripts only. Source freshness belongs to the checkout, even if an
    // inherited environment points at an installation.
    const packaged = existsSync(resolve(root, '../product.json'))
      && !existsSync(resolve(root, 'src')) && !existsSync(resolve(root, 'package.json'));
    if (packaged) {
      if (!existsSync(bundle)) throw new Error(`Dashboard bundle missing: dist/${entry}.js. Reinstall Gitgo.`);
    } else {
      const {currentBuild} = await import('./build-state.mjs');
      if (!currentBuild(root) || !existsSync(bundle)) {
        startupMark('launcher.rebuild');
        const bun = probes.find(probe => probe.runtime === 'bun' && probe.available) || probeLaunchRuntime('bun', process.env.GITGO_BUN || 'bun');
        if (!bun.available) throw new Error('Dashboard source changed; a supported Bun is required to rebuild before launch.');
        console.error('[gitgo-dashboard] Rebuilding changed Dashboard source…');
        const result = spawnSync(bun.executable, ['run', 'scripts/build.ts'], {cwd: root, env: process.env, stdio: 'inherit'});
        if (result.error || result.status !== 0 || !currentBuild(root)) throw new Error('Dashboard rebuild failed; refusing to launch an outdated bundle.');
      }
      if (!existsSync(bundle)) throw new Error('Dashboard bundle missing. Run bun run build first (build tools require Bun).');
    }
    console.error(`[gitgo-dashboard] ${selected.runtime} ${selected.version} (${selected.executable})`);
    for (const probe of probes.filter(p => !p.available)) console.error(`[gitgo-dashboard] ${probe.runtime} unavailable: ${probe.reason}`);
    startupMark('dashboard.spawn.begin');
    const child = spawn(selected.executable, [bundle, ...args], {stdio: 'inherit', env: process.env});
    startupMark('dashboard.spawn.return');
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    const handlers = signals.map(signal => {
      const handler = () => { if (!child.killed) child.kill(signal); };
      process.on(signal, handler);
      return [signal, handler];
    });
    child.on('error', error => { console.error(error.message); process.exitCode = 1; });
    child.on('exit', (code, signal) => {
      for (const [name, handler] of handlers) process.removeListener(name, handler);
      process.exitCode = code ?? ({SIGINT: 130, SIGTERM: 143, SIGHUP: 129}[signal] || 1);
    });
  }
} catch (error) {
  console.error(`[gitgo-dashboard] ${error.message}`);
  process.exitCode = 1;
}
