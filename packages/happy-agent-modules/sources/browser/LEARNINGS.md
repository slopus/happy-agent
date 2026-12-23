# Browser — learnings

## The daemon owns the browser, not the desktop app

The browser could have lived in Electron, next to the sidebar that shows it. The owner decided it
belongs to the daemon: phones and desktops already reach the daemon through one API, and the
browser must keep running when every desktop window is closed. Remote terminals made the same
choice for the same reasons.

## The person's installed Chrome, on a profile of its own

A bundled Chromium would need Happy to ship every security fix. The installed Chrome updates
itself, so it is used first, then Edge, Brave, or Chromium. The profile is separate from the
person's everyday one: Chrome 136+ refuses DevTools on the default profile, and the person's
everyday browsing is not Happy's to drive. Chrome's own password manager is off in it, because its
prompts are native UI no viewer can see.

## Headless, drawn by the viewers

A visible window would add a second Dock icon, steal focus, and be throttled when hidden. The
browser runs headless and every viewer draws it from screencast frames. Headless gives itself away
(User-Agent, screen, window sizes), so the module removes each tell before the page's first script
runs; it never calls `Runtime.enable`, which bot detectors look for, and speaks only over
`--remote-debugging-pipe`, because a debugging port would let any local process take every cookie.

## Some things need a real window

Google may refuse headless sign-in, Web Store extensions such as 1Password need the store, and
passkeys need Touch ID. "Open in a window" stops the headless browser and opens the same profile as
an ordinary window with no automation at all; closing it brings the headless browser back. Viewers
see that state instead of a frozen picture.

## One controller, sized to its viewport, always desktop Chrome

Several devices can watch at once. The one that last sent input controls, the page follows its
viewport, and the browser keeps presenting desktop Chrome even when a phone controls it — mobile
emulation would make the same session look like a different device to every site.

## Two transports, one message layer

Phones keep a WebSocket on the ordinary API. Happy Desktop reaches the daemon through a generic
`/v0` request proxy that cannot carry WebSockets without a native release, so it uses one
long-lived streaming `GET` of length-prefixed records plus `POST`ed viewer messages. Both carry the
same messages and the same acknowledgement-based flow control; a viewer lasts exactly as long as
its transport. Keep the message layer independent of either transport.

## The fake Chrome is not Chrome

Every browser test passed against the fake, and the first run against Chrome 158 still found four
faults, each a plausible reading of the protocol that Chrome does not share:

- Client Hints were empty: the metadata probe ran on `about:blank`, which is not a secure context
  and has no `navigator.userAgentData`, and an override without metadata blanks every page's hints.
  The probe now loads an `https` page Chrome answers itself through `Fetch`.
- The screen was half its size: `--screen-info` takes physical pixels. Points are now multiplied by
  the ratio.
- The isolated world never reported: without `Runtime.enable`, `Runtime.addBinding` reaches only
  worlds that already exist. The binding is now added again to each new document's world.
- A background tab's frame height resized the active one. Only the active tab is measured now, and
  only from two matching readings.

The unit tests pin each of these, and the gated live test (`BrowserModule.chrome.live.test.ts`)
checks what a page actually sees. Run it whenever the CDP sequence changes.
