# LinkDesk

Use your Android phone from your Mac, and your Mac from your phone — from anywhere, over the internet.

## What's inside

| Folder | What it is |
|---|---|
| `android/` | Android app: shares the phone screen, lets the Mac tap/swipe/type (via Accessibility), receives files, and has a "remote screen" to control the Mac. |
| `mac/` | Mac menu-bar app (Electron + a tiny Swift input helper): shares the Mac screen, lets the phone click/type, receives files, keeps the Mac awake, and opens a window to control the phone. |
| `web/controller.html` | The shared remote-screen page. Used inside both apps, and works in any browser too. |
| `tools/` | `build-mac.sh` and `build-android.sh` — build everything on a Mac. Tools are downloaded into `.tools/` inside this folder; results go to `out/`. |

## What's new in v2 (iPhone-Mirroring style)

- **Pair once:** Mac → *Pair phone* → type the phone's ID + PIN. After that the Mac reconnects by itself with a secret key (no PIN).
- **Phone window:** phone-shaped window on the Mac (⌥⌘P or the ⇄ menu). The screen streams only while it's open.
- **Notifications:** phone notifications appear on the Mac; reply to WhatsApp/SMS from the banner or the 🔔 sheet; click to open on the phone.
- **Calls:** incoming calls show with Answer/Decline; dial and search contacts from 📞 (voice stays on the phone — Android blocks call audio for apps).
- **WhatsApp:** 💬 composes a message to any number/contact and sends it automatically.
- **Files & clipboard:** drop files on the phone window; *Share → LinkDesk → Mac* on the phone; copying on the Mac makes it pasteable on the phone.
- **Phone app:** setup checklist (Control, Notifications, Calls & contacts, Keep running), paired Macs list, auto-start on boot, “let my Mac start screen sharing”.

**From any browser, anywhere:** https://b829c5bc97-oss.github.io/Code/ — type the phone's ID + PIN. Tick “Remember this browser” only on your own computer; ✕ signs out. **Data saver** (HD/SAVER button) lowers quality for slow or mobile internet.

## What's new in v3

- **Pro mode (Shizuku):** the phone shows its screen with no "Start now" prompt every time, in sharper quality (up to 1920 px, 60 fps, H.264 hardware video), with real touch and smooth mouse-wheel scrolling. Without Shizuku the app falls back to normal screen sharing.
- **Live touch:** the phone finger follows the mouse in real time (drag, hold, long-press menus), not a recorded swipe.
- **QR pairing:** the Mac / web page shows a QR code; in the phone app tap *📷 Scan QR code*. Typing the ID + PIN still works.
- **Touch ID lock:** the Mac app locks on start, when the Mac sleeps or locks, and after idle time (1–60 min). While locked the phone screen is off and notification banners hide the message text. Remembered browsers can use a fingerprint / Windows Hello lock (WebAuthn).
- **Typing fix:** WhatsApp's grey "Message" hint is no longer treated as text.

## What's new in v4 — use the phone fully while it's away

- **Unlock from the Mac:** when the phone is locked, the phone window asks for the phone's PIN/password and LinkDesk types it on the phone (Pro mode: real key presses; otherwise via Control). The PIN is never stored on the phone. Optionally *Remember on this Mac* — encrypted in the macOS Keychain and only used after Touch ID. Max 3 wrong tries per 30 minutes; a saved PIN that stops working is forgotten, never retried.
- **After a restart:** LinkDesk now starts at the lock screen (direct boot), so the Mac can type the PIN even before the first unlock. Pro mode comes back by itself if you use the start-on-boot version of Shizuku (thedjchi) with *Start on boot* + *Watchdog*.
- **Keeps itself alive:** watchdog alarm, and once Pro mode has run LinkDesk grants itself battery exemption, background start, notification access, calls/contacts, screen capture without the prompt, and switches Control back on if Android turns it off.
- **While you use it:** the phone stays awake; optional dark phone screen (🌙, Pro mode) so people near the phone can't see; the phone locks again when you close the window, lock LinkDesk, sign out of the web page or disconnect (only if LinkDesk unlocked it).
- Controls: 🔒 locks the phone, 🌙 dark screen (bottom bar).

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

v3 additions — control: `td/tm/tu{x,y}` (finger down / move / up), `scroll{x,y,dx,dy}` (Pro mode), host `info` gains `input2`, `scroll`, `pro`. QR pairing: the Mac/web page listens as `linkdesk-p-<random>` and shows `LINKDESK1:<that id>:<one-time code>:<Mac name>`; the phone sends `ANSWER {k:'scan', id, name}` to it, then the Mac logs in with `mode:'pin'` using the one-time code (valid 2 minutes, used once).

v4 additions — phone → controller `lock{locked,secure,screenOn,boot}` (also in `info`), `unlock-result{ok,why:wrong|too-many|no-control|no-pad|need-pin}`, `dark{on}`; `info` gains `unlock`, `dark`. Controller → phone `unlock{pin}`, `wake`, `dark{on}`, `mirror{on:false,lock:true}` (lock again if LinkDesk unlocked it).

File channel (`file`): `fs{id,name,size,mime}`, binary 16 KB chunks, `fe{id}`; host replies `fd{id,ok,where}`.

v2 additions — auth `mode:'key'` with `did` (denied `why:'unpaired'` if the phone removed that Mac). Control: controller → phone `mirror{on}`, `sub{notif}`, `pair-req{did,name}`, `unpair`, `notif-reply{key,text}`, `notif-action{key,i}`, `notif-open{key}`, `notif-dismiss{key}`, `call-answer`, `call-end`, `dial{number}`, `contacts{q}`, `wa{number,text,send}`, `launch{pkg}`; phone → controller `mirror{state:on|off|asking|denied}`, `paired{key,id,name}`, `notif{…}`, `notif-snapshot{items}`, `notif-removed{key}`, `notif-replied`, `call{state,name}`, `contacts{items}`, `clip-to-mac{s}`. The file channel works both ways. All signalling messages travel inside PeerJS-style `CANDIDATE` messages (field `ld`), because the public server drops anything else.

## Known limits

- Call audio can't be sent to the Mac (Android blocks it for all apps); answer from the Mac and talk on the phone or earbuds.

- Banking apps, password fields and some video apps show black (Android blocks capturing them).
- Some apps (games, a few custom keyboards) ignore typed text from Accessibility — use 📋 to paste instead.
- Android may stop sharing if the phone restarts; open LinkDesk and tap *Start sharing* again.
- The Mac app is signed only for this Mac; after a rebuild, macOS may ask for Screen Recording / Accessibility again.
- Only the Mac's main display is shared.
- Pro mode needs Shizuku running. The official Shizuku must be started by hand after a restart; the thedjchi version starts itself once the phone is on Wi-Fi.
- Nothing can switch on a phone that is fully powered off. After a restart, Android only accepts the PIN (not fingerprint) for the first unlock.
- Unlocking works with a PIN or password, not a pattern.
- A browser QR visit without “Remember” lasts for that visit only; if it drops, scan again.
