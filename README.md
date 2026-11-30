# LinkDesk

Use your Android phone from your Mac, and your Mac from your phone — from anywhere, over the internet.

## What's inside

| Folder | What it is |
|---|---|
| `android/` | Android app: shares the phone screen, lets the Mac tap/swipe/type (via Accessibility), receives files, and has a "remote screen" to control the Mac. |
| `mac/` | Mac menu-bar app (Electron + a tiny Swift input helper): shares the Mac screen, lets the phone click/type, receives files, keeps the Mac awake, and opens a window to control the phone. |
| `web/controller.html` | The shared remote-screen page. Used inside both apps, and works in any browser too. |
| `tools/` | `build-mac.sh` and `build-android.sh` — build everything on a Mac. Tools are downloaded into `.tools/` inside this folder; results go to `out/`. |

## Using it

**Mac → phone:** on the phone open LinkDesk → *Allow control* → *Start sharing*. On the Mac open LinkDesk → *Control your phone* → type the phone's ID and PIN.

**Phone → Mac:** on the Mac open LinkDesk (allow Screen Recording + Accessibility once). On the phone open LinkDesk → *Open remote screen* → type the Mac's ID and PIN.

Controls: click/tap = tap, drag = swipe, right-click = Back (phone). On a phone controlling the Mac: tap = click, double-tap = double-click, long-press = right-click, two-finger drag = scroll, ⌨️ = keyboard, 📁 = send files (saved to Downloads/LinkDesk), 📋 = send text.

## How it connects

1. Both sides connect to the free PeerJS signalling server (`0.peerjs.com`) — only used to introduce the two devices.
2. Controller → host: `hello`. Host → controller: random `challenge`. Controller → host: `sha256(challenge + ":" + PIN)`. Wrong PINs are counted; 10 wrong in 10 minutes locks for 10 minutes.
3. Host sends a WebRTC offer (screen video + `ctl` and `file` data channels). The picture and controls then go directly device-to-device, encrypted (DTLS-SRTP). If a direct path isn't possible (e.g. mobile data), the free PeerJS relay or your own TURN server is used.

Signalling messages: controller→host use type `OFFER` with `payload.k` = `hello | auth | sdp | ice | bye`; host→controller use type `ANSWER` with `payload.k` = `challenge | denied | sdp | ice | bye`.

Control channel (`ctl`, JSON): Android host — `tap`, `long`, `swipe{pts,d}`, `key{k}`, `text{s}`, `bksp`, `enter`, `paste{s}`, `clip{s}`. Mac host — `mm/md/mu{x,y,b,n}`, `wh{dx,dy}`, `kd/ku{c}`, `combo{c[]}`, `text{s}`, `paste{s}`, `clip{s}`, `reset`. Coordinates are 0–1 of the real screen. Host → controller: `info{os,name,w,h,bat}`, `warn{s}`.

File channel (`file`): `fs{id,name,size,mime}`, binary 16 KB chunks, `fe{id}`; host replies `fd{id,ok,where}`.

## Known limits

- Banking apps, password fields and some video apps show black (Android blocks capturing them).
- Some apps (games, a few custom keyboards) ignore typed text from Accessibility — use 📋 to paste instead.
- Android may stop sharing if the phone restarts; open LinkDesk and tap *Start sharing* again.
- The Mac app is signed only for this Mac; after a rebuild, macOS may ask for Screen Recording / Accessibility again.
- Only the Mac's main display is shared.
