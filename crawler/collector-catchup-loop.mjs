import { bootstrap } from './collector-bootstrap.mjs';

// A dedicated PM2 entry point keeps the one-shot CLI and systemd service intact.
if (process.argv[2] !== 'catch-up' || process.argv[3] !== '--loop') {
  console.error('catchup_loop_arguments_invalid');
  process.exitCode = 1;
} else {
  await bootstrap();
}
