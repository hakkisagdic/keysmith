// Container entrypoint: render the config from the environment, then run the gateway.
import { writeServerConfig } from './server-config.js';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

try {
  writeServerConfig(process.env);
} catch (e) {
  process.stderr.write(`keysmith-server: ${e.message}\n`);
  process.exit(2);
}
const cli = fileURLToPath(new URL('../../src/cli.js', import.meta.url));
const child = spawn(process.execPath, [cli, 'serve'], { stdio: 'inherit' });
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => child.kill(sig));
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 143 : 1)));
