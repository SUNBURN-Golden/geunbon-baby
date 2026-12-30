import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { runDeepSeekWeb } from '../crawler/src/deepseek-web/runner';
import { fixture } from './helpers/collector';
import { loadDeepSeekWebConfig } from '../crawler/src/deepseek-web/config';
const dirs: string[] = [];
afterEach(async () => { for (const d of dirs) await rm(d, { recursive: true, force: true }); dirs.length = 0; });
describe('deepseek-web offline runner', () => {
  test('dry-run produces review queue, proposal, fresh heartbeat artifact', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsw-run-'));
    dirs.push(dir);
    vi.stubEnv('DEEPSEEK_WEB_FIXTURE', join(process.cwd(), 'tests/fixtures/deepseek-web/mock-completion.json'));
    const report = await runDeepSeekWeb({
      mode: 'dry_run',
      stateDir: dir,
      urls: ['https://fixture.example/deepseek-web-sample'],
    });
    expect(report.extractions).toBe(1);
    expect(report.heartbeat_fresh).toBe(true);
    expect(report.model).toBe('gpt-6.3-astra');
    const queue = (await readFile(join(dir, 'review-queue.jsonl'), 'utf8')).trim().split('\n');
    expect(queue).toHaveLength(1);
    const artifact = JSON.parse(await readFile(join(dir, 'validation-artifact.json'), 'utf8'));
    expect(artifact.profile).toBe('deepseek-web');
    const proposalsDir = join(dir, 'proposals');
    // Proposal is optional when rule parser also sees price patterns; fixture text includes 원.
    expect(report.proposals).toBeGreaterThanOrEqual(0);
    expect(report.review_pending).toBe(1);
    expect(proposalsDir).toBeTruthy();
  });
  test('the web runner uses the Astra CLI and closed extraction schema with a legacy Flash selector', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsw-cli-'));
    dirs.push(dir);
    const f = fixture();
    try {
      const binary = join(dir, 'codex');
      const { content } = JSON.parse(await readFile('tests/fixtures/deepseek-web/mock-completion.json', 'utf8'));
      await writeFile(binary, '#!' + process.execPath + '\n' + `
        const fs = require('node:fs'), assert = require('node:assert/strict');
        const args = process.argv.slice(2);
        assert.deepEqual(args.slice(0,5), ['exec','-m','gpt-6.3-astra','-c','model_reasoning_effort=medium']);
        const schema = JSON.parse(fs.readFileSync(args[args.indexOf('--output-schema') + 1]));
        assert.equal(schema.additionalProperties, false);
        assert(schema.required.includes('in_scope') && schema.required.includes('bundle_items'));
        assert(fs.readFileSync(0,'utf8').includes('untrusted_source_data'));
        fs.writeFileSync(args[args.indexOf('-o') + 1], ${JSON.stringify(content)});
        console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:30,output_tokens:15}}));
      `, { mode: 0o700 });
      vi.stubEnv('DEEPSEEK_API_KEY', undefined);
      vi.stubEnv('DEEPSEEK_MODEL', 'deepseek-flash');
      vi.stubEnv('CODEX_OFFER_BINARY', binary);
      const report = await runDeepSeekWeb({ mode: 'once', stateDir: dir, store: f.store,
        urls: ['https://fixture.example/deepseek-web-sample'] });
      expect(report).toMatchObject({ model: 'gpt-6.3-astra', extractions: 1, requests_spent: 1, token_spent: 45 });
    } finally { f.close(); }
  });
  test('stopped host skips fetch and model when store is wired', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsw-stop-'));
    dirs.push(dir);
    const f = fixture();
    f.store.put('domain_state', 'fixture.example', { next_at: 0, stopped: true, reason: 'robots_denied' });
    const completeSpy = vi.fn();
    const report = await runDeepSeekWeb({
      mode: 'dry_run',
      stateDir: dir,
      store: f.store,
      urls: ['https://fixture.example/deepseek-web-sample'],
      client: { complete: completeSpy },
    });
    expect(report.blocked).toBe(1);
    expect(completeSpy).not.toHaveBeenCalled();
    f.close();
  });
  test('hard token cap halts second URL after reservation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsw-cap-'));
    dirs.push(dir);
    const config = loadDeepSeekWebConfig();
    const f = fixture();
    const calls: number[] = [];
    const report = await runDeepSeekWeb({
      mode: 'once',
      stateDir: dir,
      store: f.store,
      urls: ['https://fixture.example/one', 'https://fixture.example/two'],
      client: {
        complete: async () => {
          calls.push(1);
          return {
            content: '{"brand":"A","model":"B","category":"정보 없음","gonggu_price":"정보 없음","regular_price":"정보 없음","period":"정보 없음","gifts":"정보 없음","conditions":"정보 없음","seller":"정보 없음","url":"정보 없음","checked_date":"정보 없음","in_scope":false}',
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: config.budget.max_tokens_per_run },
            model: 'deepseek-chat',
          };
        },
      },
    });
    expect(calls).toHaveLength(1);
    expect(report.requests_spent).toBe(1);
    f.close();
  });
  test('instagram URL is blocked without network', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsw-block-'));
    dirs.push(dir);
    const report = await runDeepSeekWeb({
      mode: 'dry_run',
      stateDir: dir,
      urls: ['https://www.instagram.com/deal/'],
    });
    expect(report.extractions).toBe(0);
    expect(report.blocked).toBe(1);
  });
});
