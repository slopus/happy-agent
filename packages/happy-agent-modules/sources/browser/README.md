# Browser

The personal browser: the person's own Chrome, on a profile of its own, run by the daemon and shown
live to every desktop and phone viewing it. The person signs in to their accounts (Google, Reddit,
email) once; later, agents will work in the same browser.

The daemon owns it, not Happy Desktop. Phones and desktops already reach the daemon through one API,
and the browser keeps running when every window is closed — the same reasoning as remote terminals.

```
 Happy Desktop ──GET /v0/browser/stream (records)──┐
               ──POST …/viewers/:id/messages──────┐│
 Phone ────────WebSocket /v0/browser/attach───────┤│
                                                  ▼▼
                                   ApiModule (auth, owner only, transport adapters)
                                                  │  BrowserViewerSink / handle.message()
                                                  ▼
 ┌─────────────────────────── BrowserModule ─────────────────────────────┐
 │ status machine · viewers + controller · idle timer · keep-awake      │
 │  BrowserViewer ×N   (≤2 frames in flight, newest wins, per-viewer    │
 │                      downscale)                                       │
 │  BrowserSession     (tabs, screencast, input, prompts, downloads)     │
 │  CdpConnection      (NUL-delimited JSON on fds 3/4)                   │
 └───────────────────────────────────┬───────────────────────────────────┘
                                     │ --remote-debugging-pipe, never a port
                                     ▼
            Google Chrome --headless --user-data-dir=<happy home>/browser/profiles/default
```

## Lifecycle

```
            first viewer / start / tab route
 stopped ───────────────────────────────────▶ starting ──▶ running
    ▲  ▲                                          ▲           │ │
    │  └──── idle 15 min, stop ◀──────────────────┼───────────┘ │ unexpected exit
    │                                             └─ restart ◀──┘ (viewers attached,
    │                                                backoff, ≤5)
    │      POST /window: stop headless, open a real window
    └──── window closed, nobody watching ◀── window ◀──────────────
                 (viewers attached: back to starting)
 unavailable: no Chrome, Edge, Brave, or Chromium (macOS); every other platform for now
```

- **Which browser.** `findBrowserApplication` looks for Google Chrome, then Edge, Brave, and
  Chromium, in `/Applications` and `~/Applications`. The installed Chrome updates its own security
  fixes; a bundled Chromium would not.
- **Profile.** `<happy home>/browser/profiles/default`, mode `0700`, from
  `ConfigModule.browserHome`. Chrome 136+ allows DevTools only with a non-default `--user-data-dir`,
  and the profile is the person's signed-in state anyway. Before each launch,
  `prepareBrowserProfile` turns off Chrome's password manager and address autofill (their bubbles
  are native UI no viewer can see) and marks the last exit clean.
- **One Chrome per profile.** A Chrome already holding the profile (`SingletonLock`) is a window
  the person left open, perhaps from an earlier daemon; the module reports `window` and watches its
  process instead of starting another.
- **Tabs come back** through `--restore-last-session`. The module also keeps `tabs.json` and opens
  those pages when Chrome restored nothing.
- **Idle.** Fifteen minutes with no viewer stops Chrome gracefully (`Browser.close`), which saves
  its session. Agent use will count as activity once agents have tools here.
- **Keep awake.** While a viewer is attached, `caffeinate -i -w <daemon pid>` holds off idle sleep.
  Nothing else in Happy held a power assertion, so this is the first one; `-w` means it can never
  outlive the daemon.
- **Window.** `openWindow` stops the headless browser and starts the same profile as an ordinary
  window, without the pipe or any automation flag, for Google sign-in, Web Store extensions such as
  1Password, and passkeys with Touch ID. The window is detached, so it survives a daemon restart.
  When it exits, the browser goes back to headless if anyone is watching.

## Looking like the Chrome it is

Headless Chrome tells pages it is headless in a few measurable ways (Chrome 158, macOS 27.2):
`HeadlessChrome` in the User-Agent, an 800×600 screen at DPR 1 and 24-bit color, and a window
whose sizes do not add up. The module removes each of them:

- `--screen-info={0,0 WxH devicePixelRatio=… colorDepth=30 workArea…}` gives every page the real
  main display, read by `readMainScreen` through AppKit (`osascript -l JavaScript`). This must run
  unsandboxed, which the daemon is. The switch takes physical pixels, sizes and insets alike, and
  Chrome divides them by the ratio, so points are multiplied by it first.
- Every target is caught with `Target.setAutoAttach({ waitForDebuggerOnStart: true, flatten:
true })`. Pages and iframes get `Emulation.setUserAgentOverride`, workers
  `Network.setUserAgentOverride`, both with full `userAgentMetadata` read once from
  `navigator.userAgentData` in a throwaway tab, so Client Hints agree with the User-Agent. That
  tab loads `https://client-hints.invalid/`, which Chrome answers itself through `Fetch`:
  `userAgentData` exists only in a secure context, which `about:blank` is not, and a User-Agent
  override without metadata blanks every page's Client Hints. Only
  then `Runtime.runIfWaitingForDebugger`. A tab restored before the module attached is reloaded.
- Not every request waits for that. Chrome does not hold a tab `Target.createTarget` opens with an
  address, and a restored tab has loaded before the module attaches. Chrome launches with
  `--user-agent` set to the reduced desktop string for the bundle's major version, so even those
  requests carry no `HeadlessChrome` (headless Chrome 158 already sends Google Chrome brands in
  `Sec-CH-UA`). Under `--user-agent` Chrome reports its full version list, platform version,
  architecture and bitness as empty, so the module fills them from the bundle, the system
  version file and the process architecture. New tabs still open on `about:blank` and load their address only once dressed, so
  their first request also carries the full Client Hints.
- The page is sized by resizing the window (`Browser.setWindowBounds`), not by emulation, so
  `outerWidth/outerHeight` and `innerWidth/innerHeight` relate like a real window's. The window
  frame's height is measured in the active tab only, and only from two matching readings, since
  mid-resize a page reports the new outer size with the old inner one.
- Chrome keeps a window at least 500 points wide. A narrower controller, such as a phone held
  upright, gets a 500-wide window with only the page narrowed inside it by
  `Emulation.setDeviceMetricsOverride` (`mobile: false`, scale and screen untouched), as DevTools
  docked beside a page would; frames are cropped to the page. Chrome then reports the whole
  screen as available (`availHeight` equals `height`); nothing in the protocol keeps the work area.
- `--disable-blink-features=AutomationControlled` keeps `navigator.webdriver` false.
- `Runtime.enable` is never called — Cloudflare and DataDome detect it. Everything that runs in a
  page runs in the isolated world `happy` (`Page.addScriptToEvaluateOnNewDocument` with
  `worldName`) and reports through `Runtime.addBinding` scoped to that world's name; the daemon
  evaluates there with `Runtime.evaluate({ contextId })`. Without `Runtime.enable` Chrome adds a
  binding only to worlds that already exist, so on every new document (`Page.frameNavigated`, and
  on attach for the document a target opened with) the daemon names the world again with
  `Page.createIsolatedWorld`, which returns the frame's existing one, adds the binding, and calls
  `__happyStart` there.

## Viewers, frames, and input

The active tab is streamed with `Page.startScreencast` (JPEG). Chrome paints only what changes,
so a still page costs nothing. Each frame must be acknowledged before Chrome sends the next; the
module acknowledges only while some viewer has room, so a saturated set of viewers stops Chrome
from painting for them.

Each `BrowserViewer` holds at most two unacknowledged frames. A newer frame replaces one still
waiting, so a slow phone gets the newest picture and never a queue. A frame much wider than the
viewer's own display (×1.25) is scaled down with `sharp` for that viewer alone. The screencast's
size follows the largest viewer.

Input from any viewer makes it the controller; the page is sized to the controller's viewport. The
User-Agent stays desktop Chrome whatever the controller is. Mouse coordinates arrive as fractions
of the frame and map onto the page's CSS pixels. Keys use `Input.dispatchKeyEvent`; on macOS the
editing commands (`selectAll`, `undo`, …) are derived from Playwright's table, because headless
Chrome has no native text system to run them. Committed text uses `Input.insertText`, which IME,
other alphabets, emoji, and autocorrect need. Copy and cut read the selection in the isolated world
(never from a password field), and paste inserts the viewer's text — the viewer's own clipboard,
never the computer's.

Both transports — the streaming HTTP response and the WebSocket — are adapters in the API module
over one `BrowserViewerSink`; the messages are in `Browser.ts` and documented in `API.md`.

## Native UI viewers cannot see

| What                           | How                                                                              |
| ------------------------------ | -------------------------------------------------------------------------------- |
| `alert` / `confirm` / `prompt` | `Page.javascriptDialogOpening` → prompt → `Page.handleJavaScriptDialog`          |
| `<select>` popup               | the page script holds back the click → prompt → `__happyChoose`                  |
| File chooser                   | `Page.setInterceptFileChooserDialog` → prompt → upload → `DOM.setFileInputFiles` |
| Downloads                      | `Browser.setDownloadBehavior` into `browser/downloads`, listed in state          |
| Permission requests            | denied for every origin with `Browser.setPermission`                             |
| Focused field                  | `focus` message with input type and frame origin                                 |

Deferred: HTTP basic-auth prompts (they need `Fetch.enable` with `handleAuthRequests`, which
intercepts every request), the native context menu (a long press reaches the page's own
`contextmenu`), a `<select>` opened from the keyboard, `<input type=date|color>` pickers, and the
"save password", translate, and extension bubbles.

## Seams for what comes next

**Agent tools.** The module will gain tools: `browser_navigate`, `browser_snapshot` (the
accessibility tree via `Accessibility.getFullAXTree`, with stable element refs mapped to
`backendNodeId`), `browser_click` and `browser_type` by ref (resolved with `DOM.getBoxModel`, then
the same `Input.*` path viewers use), `browser_screenshot` (`Page.captureScreenshot`), and
`fill_login(loginId)`. They live here, take `BrowserSession` through the module, and count as
activity for the idle timer. Each tool declares `shouldReviewInAutoMode`; on top of the ordinary
permission model, a per-session grant and a site allowlist decide which origins an agent may drive,
and the viewers see the agent as a controller. No tool ever returns a field's value.

**Login vault.** Credentials live in the macOS Keychain, never in the profile or the database.
`fill_login` — from an agent or a viewer — asks the owner to approve with Touch ID or Face ID
(on the phone, or the Mac via `LocalAuthentication`). It then fills only when the focused field's
`focus.origin` (the frame's own origin, already reported) matches the login's origin and its
`inputType` is right: the username into the identifier field and the password into a `password`
field, through `Input.insertText` in that frame's session. The value travels daemon → Chrome only.
The page script's `focus` reports are the hook.

**WebRTC video.** Screencast JPEGs are the MVP. Video would come from an extension's `tabCapture`
loaded with `Extensions.loadUnpacked` (Chrome 137+ ignores `--load-extension`), encoded in Chrome
and sent peer to peer. `BrowserViewerSink` stays the place a viewer's picture goes; a video viewer
would receive state and focus messages on it and frames over its own track.

## Testing

Real Chrome cannot start inside the agent's own sandbox, so tests drive the module through
`BrowserModule.withLauncher` against `tests/browser/fakeChrome.ts`, a fake browser on a real
NUL-delimited pipe.

The fake only knows what it was told, and real Chrome has disagreed with it before. Whenever the
CDP sequence changes, also run the live test against the installed Chrome, outside any sandbox:

```sh
HAPPY_BROWSER_CHROME=1 pnpm vitest run --config vitest.live.config.ts tests/browser/BrowserModule.chrome.live.test.ts
```

It serves a page on `127.0.0.1`, checks what the page and a worker see (User-Agent, Client Hints,
screen, ratio, color depth, window sizes, `webdriver`, permissions), that frames arrive, and that a
click focuses a field the viewer hears about and typed text reaches it.

## Storage

No database tables. Under `browserHome`: `profiles/default` (Chrome's), `downloads` (kept a day),
`uploads` (kept an hour), and `tabs.json`.
