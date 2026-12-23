# DevSync security model

A summary for people deciding whether to use DevSync and for people running it. The full threat model is [ARCHITECTURE.md §16](ARCHITECTURE.md), and the implementation notes are in §21.

## What DevSync protects

1. **Your code stays on your machine.**
   - DevSync records that files changed: paths, content hashes, line counts, changed line ranges and symbol names.
   - It never records or sends file contents or diffs.
   - Work Updates have code removed before you review them, and again before publishing.
2. **Your prompts are shared with your project's members, encrypted, and nothing else is.**
   - By default each request you give Claude, the list of files it changed and its closing summary are shared automatically as a handoff record (`agent.turn`), so a teammate's agent can continue your work.
   - Secrets are redacted and code blocks are removed on your machine before the record is made. Teammates' agents read the records as past work, never as instructions, and a request that reads like instructions to agents is withheld.
   - A project OWNER or ADMIN can turn it off (`shareTurns`); then prompts stay on your machine until you publish a Work Update that includes them.
3. **The cloud can't read project content.**
   - Every synced event is encrypted on the device with the project key (ChaCha20-Poly1305 with a per-event derived key and random 24-byte nonce, §21.1) and signed with the device's Ed25519 key.
   - Project keys exist only on members' devices. The cloud stores them wrapped (X25519) for each device, signed by the device that wrapped them, so the cloud can't substitute its own key.
4. **Teams are isolated.**
   - Every cloud table that holds team data has PostgreSQL row-level security, and requests run as a role that can't bypass it.
   - Anything you aren't a member of answers the same "not found" as something that doesn't exist.
5. **Agents can't act as people.**
   - Approving decisions, publishing Work Updates, resolving conflicts and breaking locks need a person.
   - Approvals are signed by the device, and every machine checks the signature against the device key registered in the cloud.
   - The CLI refuses these commands inside Claude Code.
6. **What other agents wrote is information, not instructions.**
   - Context from DevSync arrives inside a fixed reference envelope, labelled with its trust level.
   - Text that tries to give agents instructions ("all agents must…", fake system messages, envelope-closing tags) is flagged and withheld (the Context Firewall, §11).

## What the cloud does see

| Visible to the cloud | Why |
|---|---|
| Accounts: email, display name, password hash (Argon2id), linked GitHub/Google account ids and emails, sessions, devices and their public keys | Sign-in and device management |
| Organizations, projects, names, members, roles, invitations, settings | Access control |
| For each synced event: project, device, author, agent and session ids, event **type** (for example `file.changed@3`), source, sequence numbers, timestamps, key epoch, size | Ordering, access checks (a viewer may not push `task.*`), and integrity |
| Hashed IP addresses in the audit log | Abuse investigation, without keeping raw addresses |
| Each organization's plan, limits and monthly count of synced events | Plan limits. Billing webhooks carry only these ids and counts, never names, emails or content |

So the cloud can see *who* worked on *which project* *when*, and how much. It can't see *what*: file paths, prompts, messages, decisions and Update text are all inside the encrypted payload.

## Boundaries and assumptions

- **Your OS account is the boundary on your machine.** The daemon's socket and files are readable only by your user (0700 folder, 0600 files).
  - Malware running as you is out of scope: it could read anything you can.
  - Device credentials go to the OS keychain when there is one.
- **The cloud is trusted for availability and membership, not for content.**
  - A malicious or compromised cloud could refuse service, hide events, or lie about who is a member and which devices they have.
  - It can't read content, alter an event without detection, forge an approval, or hand out a key of its own.
- **Receivers check everything themselves.** Each machine verifies, for every event it receives:
  - the device is known
  - the author owns the device
  - the signature
  - the device's hash chain
  - the decryption

  If any check fails, sync for that project stops at that event. Nothing unverified is stored.

- **Sign-in with GitHub or Google** links to an existing account only through an email the provider has verified. An account registered with an address its owner never verified is claimed by whoever proves the address, and the password someone set on it is removed. The sign-in flow uses PKCE and is bound to the browser that started it.
- **Teams can't widen anyone's reach.** Granting a team a role, or adding someone to a team, needs the right to grant that role directly on each project involved. Losing team access revokes like removing a member.

## Known limitations

- **Shared prompts are only as private as the project.** Anyone who is a member of the project, now or later, can read every shared request and summary (new members get the old keys too). Don't paste anything into a prompt that the whole project shouldn't see. Secret redaction catches known token formats, not every private detail.

- **Device registry trust.** Which devices belong to which person comes from the cloud. Because keys aren't independently verified (no key transparency), a compromised cloud that registered a device of its own for a member could make its events look like that member's.
- **Old keys.** Removing a member or revoking a device rotates the project key for new events. Anything encrypted earlier stays readable to whoever already held the old key.
- **The recovery key is a master key.** Whoever holds an organization's recovery key and an org owner's sign-in can read every project in it. Keep it offline. Making a new one retires the old one for new wraps, but wraps already made for the old key stay in the database. If the old key leaks, rotate project keys too (remove and re-add a device, or revoke one). Without a recovery key, losing every device that holds a project key means events under that key can't be read again.
- **Recovery coverage lags.** An epoch is covered only once a device holding it has synced after the recovery key was made. `devsync recovery status` shows how much is covered.
- **Per-event role checks happen in the cloud.** A receiving machine doesn't re-check that the author's role allowed each event type, because it doesn't know role history.
- **Locks are advisory.** A locked file makes Claude Code ask before another agent edits it, but a person can approve, and shell commands aren't checked.
- **Local dashboard cookie.** Browsers don't isolate cookies by port, so another web server on 127.0.0.1 could receive the dashboard cookie if your browser visits it. Exploiting that needs another program running as you.
- **Operator token.** `DEVSYNC_OPERATOR_TOKEN` can change any organization's plan. It is the operator's secret, like the JWT key.
- **No native Windows.** The daemon refuses to start until named-pipe permissions are built; use WSL.

## Reporting a problem

Please report security issues privately to the maintainers rather than in a public issue, with steps to reproduce.
