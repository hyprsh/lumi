# Apple app

SwiftUI for iOS 27.0 or later. **The iPhone app comes first.** A macOS app from the same code follows after the family rollout, for macOS 27.3 or later: ActivityKit is native on the Mac from 27.3, so both can share the Live Activity code. Swift 6 concurrency. The project is generated with XcodeGen from `project.yml`.

![Lumi on iPhone, dark: Home, Voice, Chat, Reminders and a routine](assets/mockup-dark.png)

![Lumi on iPhone, light](assets/mockup-light.png)

The mockup sets the look, not the spec. It is drawn in HTML, so where it differs from a system control, the system control wins. All content is invented. Differences:

| Mockup | We build |
|---|---|
| Hand-drawn bars, lists and menus | Standard SwiftUI bars, tabs, lists and menus |
| Talk as a round button of its own | A standard tab or bottom accessory, see [Liquid Glass](#liquid-glass) |
| List and reminder cards in chat | Chips with undo first. Interactive cards come in M4 |
| Routines on Home and in Reminders | From M4 |
| Reminders tab | From M3 |

## Structure

The tab bar has at most four elements: **Home**, **Chat**, **Reminders** (from M3) and **Talk**, which starts voice and sits apart as the primary action. **Memories** and **Profile** open from the `…` menu on Home. The later macOS app puts all five sections in a sidebar and makes Talk a toolbar button.

- **Home:** large title with the date, Lumi's one-line briefing, what's up next with check off, and what's new from Lumi: the latest routine report and the most recent chat. Plain list sections, not a widget grid.
- **Voice:** full screen from Talk or Chat. Orb, live transcript, saved-memory notice, a connection status that doesn't name the chip, and Mute, End and Chat buttons. Voice and text share one conversation.
- **Chat:** user right, Lumi left, as in Messages. Streaming text, memory chips, sources for web answers, voice button.
- **Memories:** large title, search, `Family | Private` control, tag chips for the current scope, inset grouped list, swipe to edit or delete.
- **Reminders:** lists, due dates, check off, who it's for. Also [routines](routines.md), with schedule, recent reports, pause and run now.
- **Profile:** name, language, voice, paired devices, server status. Admins also manage users.

## Liquid Glass

Standard bars, tabs, sheets and toolbars [get the material automatically](https://developer.apple.com/documentation/technologyoverviews/adopting-liquid-glass). Use `.glassEffect()` inside a `GlassEffectContainer` only for the floating voice controls and status pill. Glass is for controls, never for content. Don't put backgrounds on system bars and don't stack glass on glass. Custom tab bars are not allowed: Talk is a standard tab with the [search role](https://developer.apple.com/documentation/swiftui/tabrole/search), which the system sets apart, or a [bottom accessory](https://developer.apple.com/documentation/swiftui/view/tabviewbottomaccessory(content:)).

Check with Reduce Transparency, Reduce Motion, Increase Contrast, Dynamic Type and VoiceOver. The orb stays still with Reduce Motion, and state is also shown as text.

## Networking

- `URLSession` for HTTP and SSE (`bytes(for:)`), `URLSessionWebSocketTask` for voice.
- The base URL comes from pairing and can be edited.
- The device token is in the Keychain, available after first unlock and shared with the notification extension through an access group.
- No offline reading for now. Decide after M2.
- Reconnect with backoff. If the server can't be reached, say so and mention Tailscale.

## Localization

Every visible string is in a String Catalog from the first commit, in English. German follows in M4.

| English | German |
|---|---|
| Memories | Gedächtnis |
| Reminders | Erinnerungen |
| Family / Private | Familie / Privat |
| Mute / End / Chat | Stumm / Beenden / Chat |

German is informal ("du"). Interface language and conversation language are independent.

## Distribution

GitHub Actions builds and uploads to TestFlight for internal testing. Copy the approach from [`hyprsh/slk`](https://github.com/hyprsh/slk/blob/main/.github/workflows/ios-testflight.yml) and its [`ios/build.sh`](https://github.com/hyprsh/slk/blob/main/ios/build.sh):

- Manual start, plus a run every two months, because TestFlight builds expire after 90 days.
- The GitHub-hosted `xcode-27` runner. Free, because this repo is public.
- A temporary keychain, deleted afterwards. The build number is the UTC time.
- **Manual signing.** An App Manager key cannot use Apple's cloud signing, so each target needs its own App Store profile: app, widgets and notification service. Create profiles after enabling push and the shared Keychain group, or they lack those capabilities.
- The later macOS app needs its own archive and its own profiles.

Required repository secrets are in [setup.md](setup.md#accounts-and-secrets).
