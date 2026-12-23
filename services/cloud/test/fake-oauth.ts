import { createHash, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';

export interface Person { sub: string; email: string | null; verified: boolean; name: string }

/** A fake authorization server with GitHub's and Google's identity endpoints. */
export function fakeProvider() {
  const codes = new Map<string, { challenge: string; redirectUri: string; clientId: string; person: Person }>();
  const tokens = new Map<string, Person>();
  let next: Person | null = null;
  const seen: { tokenRequests: number; badPkce: number } = { tokenRequests: 0, badPkce: 0 };
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const json = (status: number, v: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
    let body = '';
    req.on('data', (c) => { body += String(c); });
    req.on('end', () => {
      if (url.pathname === '/authorize') {
        const q = url.searchParams;
        if (q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge') || !next) return json(400, { error: 'bad request' });
        const code = randomUUID();
        codes.set(code, { challenge: q.get('code_challenge')!, redirectUri: q.get('redirect_uri')!, clientId: q.get('client_id')!, person: next });
        res.writeHead(302, { location: `${q.get('redirect_uri')}?code=${code}&state=${encodeURIComponent(q.get('state') ?? '')}` });
        return res.end();
      }
      if (url.pathname === '/token' && req.method === 'POST') {
        seen.tokenRequests += 1;
        const f = new URLSearchParams(body);
        const c = codes.get(f.get('code') ?? '');
        codes.delete(f.get('code') ?? '');
        if (!c || f.get('client_secret') !== 'shh' || f.get('client_id') !== c.clientId || f.get('redirect_uri') !== c.redirectUri) return json(400, { error: 'invalid_grant' });
        if (createHash('sha256').update(f.get('code_verifier') ?? '').digest('base64url') !== c.challenge) { seen.badPkce += 1; return json(400, { error: 'invalid_grant' }); }
        const token = randomUUID();
        tokens.set(token, c.person);
        return json(200, { access_token: token, token_type: 'bearer' });
      }
      const who = tokens.get((req.headers.authorization ?? '').replace('Bearer ', ''));
      if (!who) return json(401, { message: 'Bad credentials' });
      if (url.pathname === '/gh/user') return json(200, { id: Number(who.sub), login: who.name.toLowerCase(), name: who.name });
      if (url.pathname === '/gh/user/emails') return json(200, who.email ? [{ email: 'other@x.test', primary: false, verified: true }, { email: who.email, primary: true, verified: who.verified }] : []);
      if (url.pathname === '/google/userinfo') return json(200, { sub: who.sub, email: who.email, email_verified: who.verified, name: who.name });
      return json(404, {});
    });
  });
  return { server, codes, seen, as: (p: Person) => { next = p; } };
}


/** Listen on a free port; returns the base URL and the provider config pointing at it. */
export async function listenFake(p: ReturnType<typeof fakeProvider>): Promise<{ base: string; config: (api: '/gh' | '/google/userinfo') => { clientId: string; clientSecret: string; authorizeUrl: string; tokenUrl: string; apiUrl: string } }> {
  await new Promise<void>((r) => p.server.listen(0, '127.0.0.1', () => r()));
  const addr = p.server.address();
  if (!addr || typeof addr === 'string') throw new Error('no address');
  const base = `http://127.0.0.1:${addr.port}`;
  return { base, config: (api) => ({ clientId: 'devsync-client', clientSecret: 'shh', authorizeUrl: `${base}/authorize`, tokenUrl: `${base}/token`, apiUrl: `${base}${api}` }) };
}
