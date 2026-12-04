// Keep Playwright call logging disabled for this credentialed entry point.
delete process.env.DEBUG;
delete process.env.PWDEBUG;
delete process.env.NODE_DEBUG;
import { register } from 'tsx/esm/api';
register();
try {
  const { main } = await import('./src/ig-research/cli.ts');
  await main(process.argv.slice(2));
} catch {
  console.error('ig_research_initialization_failed');
  process.exitCode = 1;
}
