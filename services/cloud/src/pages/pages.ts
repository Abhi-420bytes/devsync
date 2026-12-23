import type { FastifyInstance } from 'fastify';

/**
 * Minimal pages a human needs to finish the email and device flows. Replaced by the Next.js
 * cloud target in Phase 7. Tokens arrive in the URL fragment, so they never reach server logs or referrers.
 */
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'";

const LOGIN = `
<form id="login" hidden>
  <p>Sign in to continue.</p>
  <label>Email <input name="email" type="email" autocomplete="username" required></label>
  <label>Password <input name="password" type="password" autocomplete="current-password" required></label>
  <button>Sign in</button>
</form>`;

const BODIES: Record<string, { title: string; html: string }> = {
  'verify-email': { title: 'Verify email', html: '<h1>Verify your email</h1><p id="msg">Verifying…</p>' },
  'reset-password': {
    title: 'Reset password',
    html: `<h1>Choose a new password</h1>
<form id="reset"><label>New password (12+ characters) <input name="password" type="password" minlength="12" autocomplete="new-password" required></label><button>Save password</button></form>
<p id="msg"></p>`,
  },
  device: {
    title: 'Approve device',
    html: `<h1>Approve a device</h1>
<p>Only approve a code that your own DevSync CLI or VS Code extension is showing you right now.</p>
${LOGIN}
<form id="approve"><label>Code <input name="code" autocomplete="off" required placeholder="XXXX-XXXX"></label><button>Approve device</button></form>
<p id="msg"></p>`,
  },
  invite: {
    title: 'Project invitation',
    html: `<h1>Project invitation</h1>
${LOGIN}
<div id="actions" hidden><p>Accept the invitation with the account you're signed in with?</p><button id="accept">Accept</button> <button id="decline">Decline</button></div>
<p id="msg"></p>`,
  },
};

const CSS = `body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;color:#1d1d1f;background:#fff}
@media(prefers-color-scheme:dark){body{color:#e8e8ea;background:#18181b}input{background:#27272a;color:inherit}}
label{display:block;margin:.75rem 0}input{display:block;width:100%;padding:.5rem;margin-top:.25rem;border:1px solid #8886;border-radius:6px;box-sizing:border-box}
button{padding:.5rem 1rem;border-radius:6px;border:1px solid #8888;cursor:pointer}.ok{color:#15803d}.err{color:#b91c1c}`;

const JS = `(() => {
  const frag = new URLSearchParams(location.hash.slice(1));
  history.replaceState(null, '', location.pathname); // drop the token from the address bar
  const page = document.body.dataset.page;
  const $ = (id) => document.getElementById(id);
  const show = (text, ok) => { const m = $('msg'); m.textContent = text; m.className = ok ? 'ok' : 'err'; };
  async function api(path, body) {
    const r = await fetch(path, body === undefined ? { credentials: 'same-origin' } : { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    let data = null; try { data = await r.json(); } catch {}
    return { ok: r.ok, data };
  }
  const err = (r) => (r.data && r.data.error && r.data.error.message) || 'Something went wrong';
  async function signedIn() { return (await api('/v1/me')).ok; }
  function login(then) {
    const f = $('login'); f.hidden = false;
    f.onsubmit = async (e) => { e.preventDefault();
      const r = await api('/v1/auth/login', { email: f.email.value, password: f.password.value });
      if (!r.ok) return show(err(r)); f.hidden = true; then(); };
  }
  if (page === 'verify-email') {
    api('/v1/auth/verify-email', { token: frag.get('t') || '' }).then((r) => show(r.ok ? 'Email verified. You can sign in now.' : err(r), r.ok));
  }
  if (page === 'reset-password') {
    const t = frag.get('t') || '';
    $('reset').onsubmit = async (e) => { e.preventDefault();
      const r = await api('/v1/auth/password-reset/confirm', { token: t, newPassword: e.target.password.value });
      show(r.ok ? 'Password changed. All your sessions and devices were signed out.' : err(r), r.ok); if (r.ok) e.target.hidden = true; };
  }
  if (page === 'device') {
    const f = $('approve'); f.code.value = frag.get('code') || '';
    const approve = async () => { const r = await api('/v1/device/approve', { userCode: f.code.value });
      show(r.ok ? 'Approved "' + r.data.device.name + '". You can return to your terminal.' : err(r), r.ok); if (r.ok) f.hidden = true; };
    f.onsubmit = async (e) => { e.preventDefault(); if (await signedIn()) approve(); else { f.hidden = true; login(() => { f.hidden = false; approve(); }); } };
  }
  if (page === 'invite') {
    const t = frag.get('t') || '';
    const ready = () => { $('actions').hidden = false;
      $('accept').onclick = async () => { const r = await api('/v1/invitations/accept', { token: t });
        show(r.ok ? 'You joined "' + r.data.project.name + '" as ' + r.data.project.role + '.' : err(r), r.ok); if (r.ok) $('actions').hidden = true; };
      $('decline').onclick = async () => { const r = await api('/v1/invitations/decline', { token: t }); show(r.ok ? 'Invitation declined.' : err(r), r.ok); if (r.ok) $('actions').hidden = true; }; };
    signedIn().then((ok) => (ok ? ready() : login(ready)));
  }
})();`;

export function registerPages(app: FastifyInstance): void {
  for (const [page, { title, html }] of Object.entries(BODIES)) {
    app.get(`/${page}`, async (_req, reply) =>
      reply
        .header('Content-Security-Policy', CSP)
        .type('text/html; charset=utf-8')
        .send(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · DevSync</title><link rel="stylesheet" href="/assets/pages.css"></head><body data-page="${page}">${html}<script src="/assets/pages.js"></script></body></html>`),
    );
  }
  app.get('/assets/pages.js', async (_req, reply) => reply.header('Cache-Control', 'public, max-age=300').type('text/javascript; charset=utf-8').send(JS));
  app.get('/assets/pages.css', async (_req, reply) => reply.header('Cache-Control', 'public, max-age=300').type('text/css; charset=utf-8').send(CSS));
  app.get('/healthz', async () => ({ status: 'ok' }));
}
