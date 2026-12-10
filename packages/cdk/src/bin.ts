import { createInterface } from 'node:readline';
import { runCli } from './cli';

runCli(process.argv.slice(2), {
  out: (s) => process.stdout.write(s.endsWith('\n') ? s : `${s}\n`),
  err: (s) => process.stderr.write(s.endsWith('\n') ? s : `${s}\n`),
  isTTY: !!process.stdout.isTTY,
  env: process.env,
  cwd: process.cwd(),
  // Read lazily: only `chat` asks for lines.
  get lines() {
    return createInterface({ input: process.stdin, terminal: false });
  },
}).then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    process.stderr.write(`${err?.stack ?? err}\n`);
    process.exitCode = 1;
  },
);
