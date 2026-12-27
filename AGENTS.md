# AGENTS.md

Electron desktop client for `hasht-net/hasht-chat` (Rust backend and Vue frontend).
Each server window loads the frontend from the user's chosen instance. Frontend
changes ship with the server; native features and bridge changes require a desktop
release.

## Layout

- `src/main/main.ts` — entrypoint: app lifecycle, single-instance lock, IPC
  handlers, tray-quit-vs-close behavior (window close ≠ quit).
- `src/main/windows.ts` — one `BrowserWindow` + isolated session partition
  (`persist:server-<id>`) per configured server; sandboxed preload; external
  links open in the OS browser, not a new app window.
  Thread pop-outs (`openThreadWindow`, `/threads/<uuid>` only) are extra
  windows on the server's session; they don't report unread counts or raise on
  notification clicks, and closing one really closes it.
  Clipboard reads (composer Paste) prompt once per server, and only right
  after a trusted click on the composer's Paste menu item, observed by the
  isolated preload; the answer is stored in `serverStore`. Keep the preload
  selectors in step with the server's `MarkdownComposer` clipboard menu.
  Camera and microphone ask once per backend origin (each device separately);
  the answer is stored in `serverStore` (`mediaAccess`) and reset from the tray.
- `src/main/spelling.ts` — sends the right-clicked word's spelling suggestions
  to the page for that menu; Add to Dictionary only accepts the reported word.
- `src/main/serverStore.ts` — persisted server list (`electron-store`),
  never credentials — each server keeps its own auth (a bearer token in that
  session partition's localStorage), isolated per partition. The page reports
  the signed-in username for the picker (`setAccount` → `account:set`).
- `src/main/tray.ts` — tray icon/menu, per-server unread badge counts.
- `src/main/nativeAuth.ts` — browser-handoff passkey sign-in (`/api/auth/native/*`)
  over the `hasht://` deep-link scheme, registered/handled from `main.ts`. Offered on
  all platforms (`needsBrowserSignIn` in `serverPreload.ts`) so browser password
  managers can supply passkeys. `appImageProtocol.ts` installs the per-user Linux
  AppImage callback launcher using the persistent `APPIMAGE` path and writes
  `mimeapps.list` itself; `xdg-mime` only verifies when present.
  Approving in the browser needs a passkey or password step-up; there is no
  code to compare. `native-auth:start` still returns the deprecated
  `match_code` for pages from older servers.
  `hasht://signin?server=<origin>` (the web app's "Sign in to the App") runs the
  same flow from a browser: a dialog confirms the host before contacting it, https origins
  only, and a new server is added only once sign-in succeeds.
- `src/main/updater.ts` — `electron-updater` wiring against the GitHub
  releases feed configured in `electron-builder.yml`'s `publish:` block.
  Windows NSIS validates the locally configured Authenticode publisher.
  NSIS and AppImage use an embedded Ed25519 key to authenticate the update
  digest and require a signed version strictly newer than the installed build.
  Checks at launch and at most daily after; automatic downloads wait until the user
  is away (idle, plugged in, no audio). Explicit window-bar downloads start immediately. The page's window bar shows the
  state via `getUpdateState` / `queueUpdate` / `installUpdate`.
  "Include Beta Updates" (tray and app menu) switches `allowPrerelease`;
  without an explicit choice, the build's own version decides (a `-beta`
  build follows prereleases). Turning it off never downgrades.
- `src/main/loginItem.ts` — "Open at Login" (tray, macOS app menu, picker, and
  the page's settings and one-time offer via `chatDesktop`; the offer is
  remembered per device in `serverStore`). Server pages need native confirmation
  to change the setting. Electron login items on
  macOS/Windows, an XDG autostart entry on Linux.
  A login launch keeps the server window hidden in the tray.
  `build/installer.nsh` removes the Windows Run value on uninstall.
- `src/main/audioRecovery.ts` — Linux only: restarts Chromium's audio process
  when it lost PulseAudio/PipeWire (no devices until an app restart) or started
  before it (stuck on raw ALSA). Its device probe also makes Chromium send
  pages `devicechange` after a hotplug. `hasht-chat`'s `VoiceEngine` restores a
  call's audio afterwards.
- `src/main/screenShare.ts` — display-media handler (Electron refuses
  `getDisplayMedia` without one), preferring the OS picker; plus the macOS
  screen-recording status/settings the page can't reach itself.
- `src/preload/serverPreload.ts` — sandboxed bridge into the server's own
  page. Reads unread *channel* count (not message count) from
  `document.title`'s existing `(N) Title` format (see `hasht-chat` repo's
  `frontend/src/App.vue`) — no frontend changes needed. Also wraps the page's
  `Notification` so a real click raises the window, which the page's own
  `window.focus()` can't do once it's hidden. It also replaces same-tag
  notifications itself; Electron drops a same-tag replacement's click. Keep this bridge
  minimal; it's the only thing standing between an untrusted self-hosted
  server and the main process.
- `src/preload/pickerPreload.ts` + `src/renderer-picker/` — the welcome /
  onboarding screen (shown on first run and from the tray menu): pick Hasht
  Cloud (chat.hasht.net) or enter a self-hosted server, plus the list of
  already-added servers with their usernames ("Add a server" sits behind "+").
  Mirrors hasht-app's picker, including hasht-chat's tokens and bundled
  Manrope (`fonts/`, OFL); keep the three in step.
- `electron-builder.yml` — mac (dmg/zip), Windows (nsis), Linux
  (AppImage/deb/rpm), each x64+arm64. Signing/notarization via env vars, not
  checked in.

## Conventions

- Every server window: `contextIsolation: true`, `sandbox: true`,
  `nodeIntegration: false`. Don't weaken this — servers are user-supplied,
  potentially untrusted hosts.
- New IPC surface goes through `contextBridge.exposeInMainWorld`, never
  raw `ipcRenderer`/Node exposed to a renderer.
- Build: `npm run build` (tsc). Dev: `npm run dev`. Package:
  `npm run dist:mac|win|linux`.

## Releases

The release workflow requires macOS Developer ID signing and notarization
(`docs/macos-signing.md`), Windows Authenticode publisher signing, and detached
NSIS and AppImage update signatures (`docs/desktop-update-signing.md`). Deep links and
`electron-updater` are implemented in `src/main/nativeAuth.ts` and
`src/main/updater.ts`.
