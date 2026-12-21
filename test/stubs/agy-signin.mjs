import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';

const [mode, marker] = process.argv.slice(2);
const result = (response) => console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response } }));

switch (mode) {
  case 'prompt':
    process.on('SIGTERM', () => {});
    process.stdout.write('Please sig');
    setTimeout(() => process.stdout.write('n in to continue:\n'), 25);
    setInterval(() => {}, 1000);
    break;
  case 'prompt-at-eof':
    process.stdout.write('Please sign in to continue:');
    break;
  case 'split-success':
    process.stderr.write('Authentication');
    setTimeout(() => {
      process.stderr.write(' succeeded\n');
      result('Signed in.');
    }, 100);
    break;
  case 'boundary-success':
    process.stderr.write(`${'x'.repeat(4090)}\nLogin successful\n`);
    result('Signed in.');
    break;
  case 'late-prompt':
    process.stderr.write(`${'é'.repeat(2048)}\nLogin required\n`);
    process.exitCode = 1;
    break;
  case 'late-prompt-success':
    process.stderr.write(`${'é'.repeat(2048)}\nLogin required\n`);
    result('Login required is the heading.');
    break;
  case 'prompt-after-text':
    result('{"final":"Unconfirmed answer."}');
    if (marker) {
      const check = setInterval(() => {
        if (!existsSync(marker)) return;
        clearInterval(check);
        process.stderr.write('Login required\n');
      }, 10);
    } else {
      setTimeout(() => process.stderr.write('Login required\n'), 100);
    }
    setInterval(() => {}, 1000);
    break;
  case 'late-prompt-after-text':
    result('Diagnostic text, not a tool reply.');
    process.stderr.write(`${'x'.repeat(4096)}\nLogin required\n`);
    process.exitCode = 1;
    break;
  case 'silent': {
    const child = spawn(process.execPath, ['-e', `
      process.on('SIGTERM', () => {
        require('node:fs').writeFileSync(process.argv[1], 'stopped');
        process.exit();
      });
      process.send('ready');
      setInterval(() => {}, 1000);
    `, marker], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    child.once('message', () => writeFileSync(marker, 'ready'));
    process.on('SIGTERM', () => {});
    child.once('exit', () => process.exit());
    break;
  }
  case 'delayed':
    setTimeout(() => result('The delayed answer.'), 250);
    break;
  case 'fallback':
    console.log('Fallback answer.');
    break;
}
