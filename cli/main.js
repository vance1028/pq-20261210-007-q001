import { help, run } from './commands.js';

try {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    process.stdout.write(help());
  } else {
    const result = await run(args);
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  }
} catch (error) {
  const code = error.code || 'UNEXPECTED_ERROR';
  process.stderr.write(JSON.stringify({ error: code, detail: error.message }) + '\n');
  process.exitCode = code === 'ARGUMENTS' ? 2 : 1;
}
