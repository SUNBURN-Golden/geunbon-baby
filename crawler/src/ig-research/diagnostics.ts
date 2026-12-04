import { writeFile } from 'node:fs/promises';
import type { Page } from 'playwright';
import { safeHaltLocation } from '../../lib/halt';
import { redactionRules } from '../../lib/redact';
import { writeJson } from './local';

const privateControls = 'input, textarea, select, [contenteditable], [role="textbox"], iframe, canvas, object, embed, video';

export async function captureLoginDiagnostics(base: string, page: Page, username: string, haltUrl?: string) {
  const rules = [
    ...redactionRules(),
    ...[process.env.AGAMAJUNG_IG_PASSWORD, username].filter((value): value is string => !!value)
      .map(value => ({ source: value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags: 'gi', replacement: '[redacted]' })),
    { source: /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.source, flags: 'gi', replacement: '[redacted]' },
  ];
  const scrub = (value: string) => rules.reduce((safe, rule) => safe.replace(new RegExp(rule.source, rule.flags), rule.replacement), value);
  const location = safeHaltLocation(page.url()) ?? safeHaltLocation(haltUrl);
  let excerpt: string | null = null;
  const paths: string[] = [];
  try {
    const png = await page.screenshot({
      type: 'png', timeout: 5000, caret: 'hide', maskColor: '#000',
      // Screenshot styles apply inside shadow DOM and frames as well.
      style: `${privateControls} { visibility: hidden !important; opacity: 0 !important; }`,
      mask: [
        page.locator(privateControls),
        ...rules.map(rule => page.getByText(new RegExp(rule.source, rule.flags.replace('g', '')))),
      ],
    });
    await writeFile(base + '.png', png, { mode: 0o600, flag: 'wx' });
    paths.push(base + '.png');
  } catch { /* An unavailable screenshot must not replace the login halt. */ }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const readText = page.locator('body').evaluate((body, selector) => {
      if (body.matches(selector) || !body.getClientRects().length) return '';
      // Read rendered text after hiding editable controls. Never read values.
      for (const element of body.querySelectorAll<HTMLElement>(selector)) {
        element.style.setProperty('display', 'none', 'important');
      }
      return (body as HTMLElement).innerText;
    }, privateControls, { timeout: 5000 });
    // The locator timeout does not bound execution once the callback starts.
    const text = await Promise.race([readText, new Promise<null>(resolve => { timer = setTimeout(resolve, 5000, null); })]);
    if (text !== null) excerpt = scrub(text).replace(/\s+/g, ' ').trim().slice(0, 1500);
  } catch { /* A missing or detached body still permits a URL record. */ }
  finally { clearTimeout(timer); }
  try {
    await writeJson(base + '.json', { url: location && scrub(location), excerpt });
    paths.push(base + '.json');
  } catch { /* A diagnostic write failure must not replace the login halt. */ }
  return paths;
}
