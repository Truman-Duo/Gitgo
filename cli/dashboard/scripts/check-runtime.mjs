import {assertRuntimeSecurity, probeLaunchRuntime} from './runtime.mjs';
try {
  assertRuntimeSecurity();
  if (process.argv.includes('--bootstrap-node') && !probeLaunchRuntime('node', process.execPath).available) {
    throw new Error('Node cannot bootstrap the Windows source dashboard');
  }
  console.log('Runtime security check:', process.versions.bun ? 'Bun ' + process.versions.bun : 'Node ' + process.versions.node);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
