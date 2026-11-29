# Hush

Messages from the void. Send it. Burn it. Forget it.

Formerly Nullnote. Links sealed before the rename still open, because the protocol strings and payload versions were left untouched.

Your message is sealed in the browser (PBKDF2-SHA-256, 600k rounds, then AES-256-GCM), shared as a link, and the room code travels separately. Nothing is sent to a server.

Every message expires 12 hours after sealing. The expiry is bound into the encryption, so a link can't be edited to extend it. Links made by VOIDPOST v1 and v2 still open, but they have no expiry.

**Honest limit:** there is no server, so Nullnote cannot delete a link that someone has already copied. The 12-hour rule and burn are enforced by the app.

**Scanning.** The Receive tab carries a scanner button: point the camera at a Hush QR code and it opens the message link. Decoding uses the browser's `BarcodeDetector` where it exists and falls back to jsQR (loaded on first use, SRI-pinned). The camera needs a secure context (https or localhost); where live camera access is unavailable, the scanner sheet offers a photo fallback — a still image needs no camera permission, so it also works on `file://`.

**Burn rules.** A message can carry a session length (5 / 15 / 30 / 60 minutes) and an open budget (10 / 50 / 100 opens). Both are authenticated, so a link cannot be edited to relax them. The session length is enforced by the reading view; the open budget is counted in this browser's storage, which means it is shared by every reader who opens the message on the same device — not across devices. A real cross-device counter would need server state, which Hush deliberately does not have.

Payload v4 (`#vp4.…`) carries the expiry and open budget in authenticated data. v3 (`#vp3.…`) links still open — including ones sealed by v2.3/v2.4, which authenticated the open budget instead of the expiry; both forms are tried. v1 (`#vp1.`) and v2 (`#vp2.`) links still open; the older ones predate the open budget, and have none.

## Run

Open `index.html` in a current browser, or serve the folder over https (GitHub Pages works as-is).

## Layout

- `index.html`: markup, CSP, inlined Solar icon symbols and the goo filter
- `css/styles.css`: Paper & Ash tokens, gooey Send/Receive control, animations
- `js/crypto.js`: crypto core (v3 with expiry; v1 and v2 still open)
- `js/app.js`: UI controller (routing, composer, reader, expiry, timers)

## Features

- 6-character room codes, generated for you; never added to the link, never leaves the page
- File rooms: device-to-device file transfer over WebRTC (signaling by pasted text; public STUN only, no server, no TURN); invitations and replies travel as Hush code links; raw `NNF1` and `NNA1` text are still accepted
- 12-hour expiry with a live countdown in the reader
- Burn after opening, timed sessions, hidden preview
- Clears the open message if the tab is in the background for a minute
- Clear draft, copy message, share link, Esc to close, Ctrl/Cmd+Enter to seal
- Remembers delivery settings and dark/light theme
- Reply from the reader, with the message quoted and your reactions carried over; reactions are stored per message on this device only
- Photo scanner fallback, small M3E scanner FAB that shrinks to an icon on scroll, clear-draft button, auto-growing composer

## Icons and components

Solar (linear) icons from `@iconify-json/solar`, inlined as SVG symbols. Material 3 Expressive web components (`@m3e/web` 2.13.7) from unpkg.

## Checks

Crypto: round trip, tamper detection (edited expiry or burn flag fails), v1/v2 compatibility, 12-hour expiry. UI in headless Chromium: send, seal, open, wrong passphrase, burn, hidden preview, Esc, theme, generate, clear draft, 5-word rule, expiry countdown, expired link refused.
