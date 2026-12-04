import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const port = Number(process.env.PORT ?? 4314);
const address = `http://127.0.0.1:${port}/control`;
const app = spawn('npx', ['next', 'start', '--hostname', '127.0.0.1', '--port', String(port)], {
  cwd: fileURLToPath(new URL('..', import.meta.url)),
  env: { ...process.env, NODE_ENV: 'production' },
  stdio: 'inherit',
});

app.on('exit', code => process.exit(code ?? 1));
for (let attempt = 0; attempt < 120; attempt += 1) {
  try {
    const response = await fetch(address);
    if (response.ok) {
      process.stdout.write(`Mission control ready on ${address}\n`);
      break;
    }
  } catch {
    // Wait for Next to bind its port.
  }
  if (attempt === 119) {
    app.kill();
    throw new Error(`Mission control did not answer on ${address}`);
  }
  await new Promise(resolve => setTimeout(resolve, 500));
}
