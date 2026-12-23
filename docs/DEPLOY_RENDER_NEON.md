# Put DevSync Cloud on the internet for free (Render + Neon)

DevSync Cloud runs on **Render** (free web service) with its database on **Neon** (free PostgreSQL). Everyone on the
team then signs in to the same `https://…onrender.com` address from anywhere. No laptop has to stay on.

What the free plans mean for you (checked December 2026; free plans change, so look at both sites):

- **Render free web service:** it sleeps after 15 minutes with no traffic. The first request after that takes about a
  minute while it wakes up. While anyone's DevSync is connected, it stays awake. 750 free hours a month, enough for one
  service running all month. Its disk is wiped on every restart, which is why the keys below go into settings.
- **Neon free plan:** 1 GB of storage and 100 compute-hours a month per project; the database pauses when idle and
  wakes on the next query. Plenty for a small team's DevSync data (events are small and encrypted).

## 1. Database (Neon)

1. Sign up at https://neon.com and create a project (any region close to you; PostgreSQL 16 or newer).
2. On the project's dashboard, click **Connect**. Turn **off** "Connection pooling", and copy the connection string. It
   looks like `postgresql://neondb_owner:…@ep-xxx.region.aws.neon.tech/neondb?sslmode=require`.
   Use this direct address, not the one with `-pooler`.

DevSync creates its tables and its restricted `devsync_app` role on first start. Every request switches to that role,
so PostgreSQL's row-level security keeps each organization's data apart.

## 2. Secret keys (on your machine)

In the `dvesync` folder:

```sh
pnpm cloud:keys
```

It prints three lines (`DEVSYNC_CLOUD_JWT_PRIVATE_KEY`, `DEVSYNC_CLOUD_JWT_PUBLIC_KEY`, `DEVSYNC_CLOUD_IP_SALT`).
Keep them secret: whoever has the private key can sign in as anyone. Don't commit them.

## 3. Server (Render)

1. Sign up at https://render.com with your GitHub account and give it access to the `devsync` repository.
2. **New → Blueprint**, pick the repository. Render reads [render.yaml](../render.yaml) and proposes the
   `devsync-cloud` web service on the free plan.
3. Fill in the values it asks for:
   - `DATABASE_URL`: the Neon connection string from step 1.
   - `DEVSYNC_CLOUD_PUBLIC_URL`: `https://devsync-cloud.onrender.com`, or whatever address Render shows for the service
     (if the name was taken, it adds letters; you can fix this value after the first deploy).
   - The three values from step 2.
4. Deploy. The first build takes a few minutes. When the service shows **Live**, open
   `https://<your service>.onrender.com/healthz`: it should say `{"status":"ok"}`.

Every push to `main` on GitHub redeploys it.

## 4. Use it

Everyone (you included), in the `dvesync` folder:

```sh
pnpm devsync daemon                                                  # keep running
pnpm devsync login --cloud https://<your service>.onrender.com       # approve the code in the browser
```

- **Accounts:** register at `https://<your service>.onrender.com/register/`. There's no email sending yet, so the
  verify link appears in Render → your service → **Logs** (search for `verify-email`). Send it to the person.
- **Organization and project:** the first person creates them (`pnpm devsync org create …`, then
  `pnpm devsync project register … --repo <repo>`), and invites the others from the project's **Members** page. The
  invitation link is in the Logs too.
- **Everyone else:** accept the invitation, then
  `pnpm devsync project bind --project <id> --repo <your clone>` and `pnpm devsync init --repo <your clone>`.

After that, every Claude Code session in the project shares what it was asked, which files it changed and its summary
(see "Handoff" in the README). A teammate's next Claude session starts with that list.

## Real email (optional)

To send sign-up and invitation emails instead of reading them in the logs, add an SMTP account (for example a free
Brevo or Resend account) and set `DEVSYNC_SMTP_URL` and `DEVSYNC_MAIL_FROM` on Render; remove `DEVSYNC_CLOUD_MAIL`.
See [OPERATIONS.md](OPERATIONS.md).

## Sign in with GitHub (optional)

Create a GitHub OAuth app (GitHub → Settings → Developer settings → OAuth Apps) with the callback URL
`https://<your service>.onrender.com/v1/auth/oauth/github/callback`, then set `DEVSYNC_OAUTH_GITHUB_CLIENT_ID` and
`DEVSYNC_OAUTH_GITHUB_CLIENT_SECRET` on Render. People can then sign in with GitHub and skip the verify link.

## If something goes wrong

- **Build fails with "out of memory":** the dashboard build is the heaviest step. The fallback is to build the
  dashboard locally and commit its output, so Render skips that step.
- **Every request fails with `permission denied to set role "devsync_app"`:** the database user can't switch to the app
  role. Run `GRANT devsync_app TO neondb_owner;` in Neon's SQL editor, then restart the service.
- **Everyone is signed out after a restart:** the three key values are missing on Render.
