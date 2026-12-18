# Apple app

SwiftUI for iOS 27.0 or later. **The iPhone app comes first.** A macOS app from the same code follows after the family rollout, for macOS 27.3 or later: ActivityKit is native on the Mac from 27.3, so both can share the Live Activity code. Swift 6 concurrency. The project is generated with XcodeGen from `project.yml`.

![Lumi on iPhone, dark: Home, Chats, a chat, Talk, Reminders, a routine, Memories and Profile](assets/mockup-dark.png)

![Lumi on iPhone, light](assets/mockup-light.png)

The mockup sets the look, not the spec. It is drawn in HTML, so where it differs from a system control, the system control wins. All content is invented. Differences:

| Mockup | We build |
|---|---|
| Hand-drawn bars, lists and menus | Standard SwiftUI bars, tabs, lists and menus |
| Talk as a round tinted tab | A standard tab with the prominent role. The system decides its look, see [Liquid Glass](#liquid-glass) |
| List and reminder cards in chat | Chips with undo first. Interactive cards come in M4 |
| Family thread in Chats | From M4 |
| Routines in Reminders and their threads in Chats | From M4 |
| Reminders tab | From M3 |

## Structure

Everything is in reach of one thumb: the tab bar, a text field above it, and swipe back.

The tab bar has four tabs: **Home**, **Chats**, **Reminders** (from M3) and **Talk**. It stays visible on every screen inside a tab. Only the microphone screen before the first Talk, pairing and a family call cover it.

A text field sits above the tab bar on every tab except Talk. On an overview it reads "Ask Lumi" and starts a new chat with what was typed. In a thread it is the composer.

**Profile** opens from the account button at the top right of Home, **Memories** from a row on Home. The later macOS app puts the sections in a sidebar and makes Talk a toolbar button.

- **Home:** large title with the date, Lumi's one-line briefing, what's up next with check off, and the row to Memories. Plain list sections, not a widget grid.
- **Chats:** the list of conversations: chats with Lumi, the family thread, and one thread per [routine](routines.md) with its reports. Unread threads have a dot. A button starts a new chat.
- **Chat:** user right, Lumi left, as in Messages. Streaming text, a chip with Undo for what Lumi saved or changed, sources for web answers. Before deleting, Lumi shows what will be gone, with Cancel and a delete button that names the thing.
- **Talk:** Lumi listens while this tab is open and stops when you leave it, so there is no End button. Orb, state as text, live transcript, saved-memory notice with Undo, a connection status that doesn't name the chip, and Mute and Chat buttons. Voice and text share one conversation. It plays the [save sound](voice.md#save-sound) on a `memory` event.
- **Reminders:** `Family | Private` control, what's due today and next, lists, and [routines](routines.md). A list opens with its items and check off. A routine opens with its schedule, recent reports, Run Now and Pause.
- **Memories:** large title, search, `Family | Private` control, tag chips for the current scope, inset grouped list, swipe to edit or delete.
- **Profile:** name, language, voice, notifications, paired devices, server status. Admins also manage users.

## Human Interface Guidelines

The app follows Apple's [Human Interface Guidelines](https://developer.apple.com/design/human-interface-guidelines). These rules shaped the design. Check every new screen against them.

| Rule | In Lumi |
|---|---|
| A [tab bar](https://developer.apple.com/design/human-interface-guidelines/tab-bars) is for navigation, not actions | Talk is a place you go to, not a button that starts something |
| The tab bar stays visible. Only a modal view covers it | Threads, lists and routines keep the tab bar |
| Tab icons are filled | SF Symbols in their fill variant |
| A [pull-down menu](https://developer.apple.com/design/human-interface-guidelines/pull-down-buttons) holds actions and needs about three of them | Profile and Memories are not behind a `…` button |
| [Color](https://developer.apple.com/design/human-interface-guidelines/color) fills one control per view | Talk, or the one main button of a modal screen. Everything else is plain |
| Tab labels and content backgrounds don't share a color | Your own chat bubbles are a soft tint, not the accent |
| Contrast is at least 4.5:1, or 3:1 from 18 pt or in bold ([accessibility](https://developer.apple.com/design/human-interface-guidelines/accessibility)) | See the accent values below |
| A control's hit area is at least 44 × 44 pt ([buttons](https://developer.apple.com/design/human-interface-guidelines/buttons)) | Also check circles, chips and small icon buttons |
| System text styles, nothing under 11 pt ([typography](https://developer.apple.com/design/human-interface-guidelines/typography)) | All text follows Dynamic Type |
| A button label is a verb in title case. One or two prominent buttons per view | "Run Now", "Pair New Device" |
| A destructive button is never the prominent one and comes with Cancel ([alerts](https://developer.apple.com/design/human-interface-guidelines/alerts)) | "Cancel" next to "Delete List", never "Yes" and "No" |
| Every gesture also has a button | Back next to swipe back. What a swipe on a row does is also in its detail view |
| [AI](https://developer.apple.com/design/human-interface-guidelines/generative-ai): say it is AI and can be wrong, ask before significant actions, put undo next to the result | "Lumi is an AI and can make mistakes." on the welcome screen and in every thread, the delete confirmation, the Undo chips |
| A [notification](https://developer.apple.com/design/human-interface-guidelines/notifications) has no action that only opens the app, and its title is not the app name | The actions are in [reminders.md](reminders.md#notifications) |
| Ask for a [permission](https://developer.apple.com/design/human-interface-guidelines/privacy) when the feature is first used. A screen before the system prompt has one button | The microphone is asked for at the first Talk, after one screen with "Continue" |

**Accent:** a soft rose-orange. As a fill `#FFA18C` with `#3A1108` on it. As text `#A63B26` in light and `#FFA98F` in dark, which keeps 4.5:1.

## Brand

![The Lumi icon in its six appearances: default, clear light, tinted light, dark, clear dark, tinted dark](assets/icon-appearances.png)

Lumi comes from *lumen*, light. The mark is the orb with a face: a lit ball in dawn colours with two dark eyes that look slightly up. A face says "someone you talk to"; a waveform read as a recording app and a plain orb was not recognisable enough.

- **Icon:** `Lumi/AppIcon.icon`, an [Icon Composer](https://developer.apple.com/documentation/Xcode/creating-your-app-icon-using-icon-composer) file. A cream background, the orb as a picture layer and the eyes as an SVG layer. Edit it in Icon Composer. The system adds the glass highlights and shadows. The ball's own shading is painted, which goes against the [guideline](https://developer.apple.com/design/human-interface-guidelines/app-icons) on painted lighting; the owner chose it for the 3D look.
- **Appearances:** the dark background and the grey values for clear and tinted are `fill-specializations` in `icon.json`. The background has no plain `fill`: with one, `ictool` 27.3 ignored the dark specialization.
- **Check a change** without a device: `"/Applications/Xcode.app/Contents/Applications/Icon Composer.app/Contents/Executables/ictool" Lumi/AppIcon.icon --export-image --output-file out.png --platform iOS --rendition Default --width 1024 --height 1024 --scale 1`, also with `Dark`, `ClearLight`, `ClearDark`, `TintedLight` and `TintedDark`.
- **In the app:** the image `LumiFace` on the welcome screen: the two icon layers without the background, cropped to the orb (the square from 182 to 842 of the 1024 canvas). Make it again when the icon changes. Planned for the Talk tab (#22): the eyes are shapes on the orb so they can move. They blink and look around, open wide while listening, look up while thinking and close when muted, and stay still with Reduce Motion.
- **Colours:** Cream `#FFF6EE`, Apricot `#FFCF9A`, Peach `#FFA18C` (the accent), Rose `#EC5A88`, Night `#2C181F`. The eyes are `#2C1220` to `#5A2440`.
- **Wordmark:** "Lumi" in Manrope Bold. The app bundles the font (`Lumi/Fonts/Manrope.ttf`, SIL Open Font License, licence beside it) for the welcome title only, as `Manrope-Bold`, and `Manrope-ExtraBold` with Bold Text. All other text stays in the system font.
- The logo is not shown throughout the app and not on the launch screen ([branding](https://developer.apple.com/design/human-interface-guidelines/branding)).

## Liquid Glass

Standard bars, tabs, sheets and toolbars [get the material automatically](https://developer.apple.com/documentation/technologyoverviews/adopting-liquid-glass). Use `.glassEffect()` inside a `GlassEffectContainer` only for the Mute and Chat buttons on Talk and the status pill. Glass is for controls and bars, [never for content](https://developer.apple.com/design/human-interface-guidelines/materials): no glass on bubbles, cards, chips or rows. Don't put backgrounds on system bars and don't stack glass on glass.

Custom tab bars are not allowed. Talk is a standard tab with the [prominent role](https://developer.apple.com/documentation/swiftui/tabrole/prominent), which the system sets apart. The text field above the tab bar is the tab view's [bottom accessory](https://developer.apple.com/documentation/swiftui/view/tabviewbottomaccessory(content:)). Not tried yet: a text field in the accessory that changes with the screen. If that fails, each screen gets its own bar above the tab bar.

Check with Reduce Transparency, Reduce Motion, Increase Contrast, Dynamic Type and VoiceOver. The orb stays still with Reduce Motion, and state is also shown as text.

## Project

```
apple-app/
  project.yml       XcodeGen; Lumi.xcodeproj, Info.plist and entitlements are generated, not in git
  Lumi/             the SwiftUI app: screens, String Catalogs, assets, the app icon and the brand font
  LumiKit/          Swift package, Foundation only: pairing link, device session, API client, SSE reader, voice socket, token store
  LumiTests/        tests that need the app's entitlements, such as the Keychain; run in the simulator
  check-strings.py  the String Catalog matches the strings in the code and uses typographic apostrophes
  build.sh          simulator build; `build.sh testflight` archives, signs and uploads (see Distribution)
  asc.ts            App Store Connect API call with the key, for the workflow's profile download
```

LumiKit holds everything that is not a view. As a package its tests run with `swift test` on a Mac without a simulator, and the later extensions and the macOS app share it.

```sh
./verify apple-app                       # XcodeGen, swift format lint, LumiKit tests, app tests on a new simulator, catalog check
cd apple-app && xcodegen generate && open Lumi.xcodeproj   # run in the simulator from Xcode
cd apple-app && APPLE_TEAM_ID=<team> xcodegen generate     # for a phone; the team ID stays out of git
```

`./verify apple-app` needs macOS with Xcode and XcodeGen, so it is not part of `./verify`; the `App` workflow runs it on the `xcode-27` runner. It creates its own simulator and deletes it, and signs ad hoc without a team, because the Keychain needs the entitlements. Xcode adds new strings to the catalog only when it builds in the IDE, so after adding a string from the command line, add it to `Lumi/Localizable.xcstrings`.

- **Pairing:** **Scan QR Code** uses VisionKit's `DataScannerViewController` and asks for the camera when it opens, only on devices that can scan. **Enter Code Manually** takes the address (`https://` is added when missing) and the code (case, spaces and dashes don't matter). A `lumi://pair` link opened on the welcome screen pairs too; on a paired device it says to unpair first. `DeviceSession` runs one pairing at a time: further links, scans and taps are ignored while one runs, and a result after Cancel or unpairing is dropped.
- **Plain `http`** only inside the home network: loopback, `10/8`, `172.16/12`, `192.168/16`, `169.254/16`, Tailscale's `100.64/10`, `::1`, `fe80::/10`, `fc00::/7`, `.local` names and names without a dot. An address in any numeric spelling (`134744072`, `0x7f.0.0.1`) is judged by the address it means, an IPv6 address without its zone. App Transport Security would let any IP address through unencrypted. A redirect is never followed, so a code or token cannot be passed on to another server.
- **The address is not editable.** The token belongs to one server, so it is never sent to another one; a moved server means unpairing and pairing again.
- **Unpairing** removes the token from this device only. The server keeps the device until an admin removes it.
- A `401` on a request that carried the token means it was revoked: the app unpairs and says so, unless the device was paired again meanwhile. `GET /api/health` and `POST /api/pair` never carry the token. A voice socket that ends `.unauthorized` is handed to the session by the screen that owns the socket, which comes with the Talk screen (#21).
- **Voice socket:** a transport failure reconnects with backoff. A refused upgrade (any HTTP answer but the switch) and a close from the server end the socket, because the server closes on purpose: `1000` replaced by another session or ended, `1008` revoked (the app treats it like a `401`), `1011` voice worker unavailable or conversation gone.

## Networking

- `URLSession` for HTTP and SSE (`bytes(for:)`), `URLSessionWebSocketTask` for voice.
- The base URL comes from pairing and cannot be edited (see Project).
- The device token and the base URL are one Keychain item, available after first unlock, never restored to another device, and shared with the notification extension through the access group `<team>.sh.hypr.lumi.shared`.
- No offline reading for now. Decide after M2.
- Reconnect with backoff. If the server can't be reached, say so and mention Tailscale.

## Localization

Every visible string is in a String Catalog from the first commit, in English. German follows in M4.

| English | German |
|---|---|
| Memories | Gedächtnis |
| Reminders | Erinnerungen |
| Family / Private | Familie / Privat |
| Mute / Chat | Stumm / Chat |

German is informal ("du"). Interface language and conversation language are independent.

## Distribution

The `TestFlight` workflow (`.github/workflows/testflight.yml`) builds and uploads to TestFlight for internal testing, copied from [`hyprsh/slk`](https://github.com/hyprsh/slk/blob/main/.github/workflows/ios-testflight.yml):

```sh
gh workflow run testflight.yml        # manual start; it also runs on the 1st of every second month
gh run watch                          # the log ends with "uploaded build <number>"
```

- It runs every two months because TestFlight builds expire after 90 days.
- The GitHub-hosted `xcode-27` runner. Free, because this repo is public.
- It writes the App Store Connect key, puts the distribution certificate in a temporary keychain with a random password, downloads the profile `Lumi App Store` with `asc.ts`, and runs `apple-app/build.sh testflight`. A last step deletes the keychain, the key and the profile even when the job fails.
- The build number is the UTC time (`YYYYMMDDHHMM`); `MARKETING_VERSION` in `project.yml` is the version.
- The build appears in App Store Connect under the app's TestFlight tab after Apple has processed it, usually within minutes. It is for internal testing only. The owner adds internal testers there; they install it with the TestFlight app.
- **Manual signing.** An App Manager key cannot use Apple's cloud signing, so each target needs its own App Store profile: app, widgets and notification service. Create profiles after enabling push and the shared Keychain group, or they lack those capabilities. A new target gets its profile name in `LUMI_PROFILE` in `project.yml` and in the export options of `build.sh`, and the workflow downloads it too.
- The later macOS app needs its own archive and its own profiles.

Required repository secrets are in [setup.md](setup.md#accounts-and-secrets).
