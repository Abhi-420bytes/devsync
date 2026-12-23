# Trying DevSync with a friend

Two people, two machines, one DevSync Cloud running on the **host's** laptop. The host's laptop is reachable only
over a private [Tailscale](https://tailscale.com) network, with HTTPS from `tailscale serve`. Nothing is public.

The DevSync daemon accepts only an `https://` cloud address (plain `http://` works only for `localhost`), which is why
the Tailscale HTTPS address is needed.

**The host's laptop must stay awake and online for the whole test.** When it's off, both machines keep working offline
and sync when it comes back.

## What each person needs

- macOS or Linux (Windows: use WSL)
- git, and Node.js with corepack (any recent Node; pnpm then downloads Node 24 for this repo by itself)
- Tailscale, signed in with their own account
- Claude Code, to try the agent features
- Access to the private DevSync repository and to a small **test repository** you both can clone (any small repo
  works; this is the code you both "work on")

## 1. Host: network

1. Install Tailscale and sign in.
2. In the Tailscale admin console:
   - *DNS* → turn on **MagicDNS** and **HTTPS certificates**.
   - *Machines* → your laptop → **Share…** → invite your friend's email. They accept it in their own Tailscale.
3. Find your laptop's HTTPS name, for example `my-laptop.tail1234.ts.net`:
   ```sh
   tailscale status --self --json | grep DNSName
   ```
   Below, `https://HOST.ts.net` means `https://` followed by that name (without the final dot).

## 2. Host: run the cloud

```sh
git clone <devsync repo> && cd dvesync
corepack enable && pnpm install && pnpm build:web

# terminal 1: the cloud (its data stays in ~/.devsync-cloud; emails are printed here)
DEVSYNC_CLOUD_PUBLIC_URL=https://HOST.ts.net pnpm cloud

# terminal 2: put it on the tailnet over HTTPS (private to your tailnet and people you shared the machine with)
tailscale serve --bg 8787
```

Open `https://HOST.ts.net` in a browser to check it answers. `tailscale serve reset` takes it off again.

**Emails aren't sent.** There's no mail server in this setup. Verification and invitation emails appear in terminal 1,
and the host copies the link from there and sends it to the friend (chat is fine).

## 3. Host: account, organization and project

```sh
# terminal 3: your daemon
pnpm devsync daemon

# terminal 4
# register at https://HOST.ts.net/register/ and open the verify link printed in terminal 1, then:
pnpm devsync login --cloud https://HOST.ts.net        # approve the code at https://HOST.ts.net/device
pnpm devsync org create --name "Test" --slug test
pnpm devsync project register --name "Test project" --org <org id> --repo /path/to/test-repo
pnpm devsync init --repo /path/to/test-repo          # connect Claude Code in that repo
pnpm devsync recovery create --org <org id>          # optional: write the printed key down
```

## 4. Friend: join

```sh
git clone <devsync repo> && cd dvesync
corepack enable && pnpm install && pnpm build:web
pnpm devsync daemon                                   # terminal 1, keep it running
```

Then:

1. Register at `https://HOST.ts.net/register/`. The **host** sends you the verify link from their terminal.
2. Host: in the cloud pages, open the project → *Members* → invite the friend's email as DEVELOPER, then send them the
   invitation link from terminal 1.
3. Friend: open the invitation link while signed in, and accept.
4. Friend, in a second terminal:
   ```sh
   pnpm devsync login --cloud https://HOST.ts.net     # approve the code in the browser
   pnpm devsync project available                     # shows the project id
   git clone <test repo> ~/test-repo
   pnpm devsync project bind --project <id> --repo ~/test-repo
   pnpm devsync init --repo ~/test-repo
   ```

## 5. Things to try

- Both run `claude` in the test repo. Ask an agent to edit a file. The other side's agent should hear about it at its
  next prompt, and `pnpm devsync sync` shows both machines in sync.
- Both edit the same function at the same time → `pnpm devsync conflicts` on each side.
- Publish a Work Update (`pnpm devsync update`). The other person's Claude can answer "what did <name> work on?".
- Open the local dashboard: `pnpm devsync dashboard`.
- Host removes the friend from the project → the friend's daemon locks it, and the key rotates.

Note what surprised you or broke. `pnpm devsync status` and the daemon terminal's output help in a bug report.

## Cleaning up

- Host: `tailscale serve reset`, then stop the cloud (Ctrl-C). Unshare the machine in the Tailscale admin console.
- Each person: `pnpm devsync init --repo <repo> --remove` and `pnpm devsync logout`.
- To start over, delete `~/.devsync-cloud` (host) and `~/.devsync` (each person).
