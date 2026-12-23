# VS Code extension: manual checklist (Phase 6)

The automated tests ([apps/vscode-extension/test/extension.test.ts](../apps/vscode-extension/test/extension.test.ts)) run the extension against a real daemon, with a stand-in for the `vscode` module. This checklist covers the parts only a real VS Code can show: layout, icons, webview rendering, dialogs and focus.

## Setup (development checkout)

1. Use a scratch DevSync home so your real one is untouched, for example `/tmp/devsync-check/home`. Use a scratch git repository, for example `/tmp/devsync-check/repo` with one commit.
2. In this repository, press **F5** and choose **Run DevSync extension**. This builds the bundle and opens an *Extension Development Host* window.
3. In that window, open the scratch repository. Then add these to its User settings (JSON). Use your own paths; the ones below are for this machine:

   ```json
   "devsync.home": "/tmp/devsync-check/home",
   "devsync.cliPath": "/Users/abhiramchalla/Library/pnpm/nodejs/24.24.0/bin/node",
   "devsync.cliArgs": [
     "--import", "file:///Users/abhiramchalla/Desktop/dvesync/node_modules/tsx/dist/loader.mjs",
     "/Users/abhiramchalla/Desktop/dvesync/apps/cli/src/main.ts"
   ]
   ```

   The CLI must run on Node 24. The system Node 20 crashes in the SQLite module.

## Checks

Tick each one, and note anything that looks wrong.

**Daemon and identity**
- [ ] The status bar shows **DevSync: offline**. The DevSync icon is in the activity bar, and each view shows "DevSync daemon is not running".
- [ ] Clicking the status bar item, then **Start the DevSync daemon**, starts it within a few seconds. Closing the Extension Development Host window doesn't stop the daemon.
- [ ] With no identity, the status bar shows **DevSync: sign in**. To test without the cloud, run `devsync dev-identity --email you@example.com --name "Your Name"` with the same home, then **DevSync: Refresh**.
- [ ] *(Cloud, if one is running)* **DevSync: Sign In** shows the code in a dialog and **Open browser** opens the approval page. After you approve, the status bar shows your project or "bind project".

**Binding**
- [ ] **DevSync: Bind Project** asks for a name and binds the folder. The status bar shows **DevSync: <name>** and an **Update** button.
- [ ] **Connect Claude Code** opens a terminal named *DevSync init* that runs `devsync init` and shows what it wrote.

**Views** (run a real Claude Code session in the scratch repo, or replay hooks)
- [ ] **Agents** lists the Claude session by label and developer. **Activity** lists its edits with an agent icon, and clicking one opens the file.
- [ ] Editing and saving a file yourself adds an Activity entry with the *person* icon (attributed to you, not "unknown").
- [ ] **Tasks**, **Memory** (search box, groups by trust, *Flagged* group) and **Decisions** show what agents reported. Right-clicking a proposed decision gives **Approve/Reject**, which asks you to confirm.
- [ ] With two sessions editing the same function, **Conflicts & Locks** shows a red conflict and a warning toast appears with **Show conflicts**. Right-click → **Resolve Conflict…** removes it.
- [ ] A lock an agent requested is listed. **Break Lock…** asks for confirmation.
- [ ] **Get Context for Current File** (editor right-click menu) opens a read-only document beside the editor, with no "save changes?" prompt when it closes.

**Work Update**
- [ ] The **Update** status-bar button opens the review panel in the editor theme's colors. Items show what was asked, the result, files and checks, and no code.
- [ ] Unticking an item greys it out. Unticking "Include what I asked" disables the Asked fields.
- [ ] **Publish…** asks in a native dialog first. **Cancel** publishes nothing; **Publish** closes the panel and confirms with the Update's reference.
- [ ] The Update is listed under **Updates**. Right-clicking it gives **Retract Update**, and afterwards it shows as retracted.
- [ ] *(Optional)* In the panel's webview developer tools (**Developer: Open Webview Developer Tools**), the console shows no Content-Security-Policy errors.

**Dashboard (Phase 7)**
- [ ] With the dashboard built (`pnpm build:web`) and the daemon started by `devsync daemon`, the globe button on **Overview** (or **DevSync: Open the Dashboard**) opens your browser, signs in, and shows your projects. The address bar has no `#code=` left in it.
- [ ] **DevSync: Manage Devices** opens the cloud's Devices page when you are signed in to the cloud, and says there are no cloud devices with a local development identity.

**Robustness**
- [ ] Stopping the daemon (`kill` its pid, or `devsync status` for the pid) switches the status bar to offline within the refresh interval. Starting it again recovers without reloading the window.
- [ ] Nothing in the Output or Developer Tools console shows extension errors during these steps.
