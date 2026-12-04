import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { USER_AGENT } from '../../lib/external/robots';
import { validatedAddresses } from '../scheduler';
import { ResearchError } from './browser';
import { emptyBusiness, externalLink, parseBusiness } from './parse';

const curl = promisify(execFile);

export async function readBioPage(link: string, proxy: string) {
  const seen = new Set<string>();
  let target = externalLink(link);
  for (let hops = 0; target && hops < 5 && !seen.has(target); hops++) {
    seen.add(target);
    const url = new URL(target);
    try {
      const [peer] = await validatedAddresses(url);
      const ip = peer.family === 6 ? '[' + peer.address + ']' : peer.address;
      const port = url.protocol === 'https:' ? 443 : 80;
      const { stdout } = await curl('curl', [
        '--disable', '--silent', '--include', '--compressed', '--proxy', proxy, '--noproxy', '',
        '--proto', '=http,https', '--connect-timeout', '10', '--max-time', '20', '--max-filesize', '2000000',
        '--user-agent', USER_AGENT, '--resolve', url.hostname + ':' + port + ':' + ip, '--', url.href,
      ], { maxBuffer: 2_100_000, timeout: 22_000, env: { PATH: process.env.PATH, LANG: 'C.UTF-8', NODE_ENV: 'production' }, encoding: 'utf8' });
      const headEnd = stdout.indexOf('\r\n\r\n');
      if (headEnd < 0) return emptyBusiness('unavailable');
      const head = stdout.slice(0, headEnd);
      const status = Number(/^HTTP\/[\d.]+\s+(\d{3})/.exec(head)?.[1]);
      if ([401, 403, 429].includes(status)) return emptyBusiness('blocked');
      if ([301, 302, 303, 307, 308].includes(status)) {
        const location = /^location:\s*(.+)$/im.exec(head)?.[1];
        if (!location) return emptyBusiness('unavailable');
        const destination = new URL(location.trim(), url);
        if (/\/(?:captcha|challenge|login|signin)(?:\/|$)/i.test(destination.pathname)) return emptyBusiness('blocked');
        target = externalLink(destination.href);
        continue;
      }
      if (status !== 200) return emptyBusiness('unavailable');
      return parseBusiness(stdout.slice(headEnd + 4), target);
    } catch (error) {
      if (typeof error === 'object' && error && 'code' in error) {
        if (error.code === 'ENOENT') throw new ResearchError('curl_unavailable');
        if ([5, 7, 97].some(code => code === error.code)) throw new ResearchError('proxy_connection_failed');
      }
      return emptyBusiness('unavailable');
    }
  }
  return emptyBusiness('unavailable');
}
