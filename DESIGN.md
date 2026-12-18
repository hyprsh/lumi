---
version: alpha
name: Lumi
description: The look of the Lumi iPhone app. Apple's system look, one warm accent and the orb with a face.
omitted:
  - section: spacing
    reason: No tokens. SwiftUI's standard margins and spacing; Lumi has no scale of its own.
  - section: rounded
    reason: No tokens. System controls bring their shapes; the one shape of our own is the orb, a circle.
  - section: motion
    reason: No tokens. The face's poses and timings live in code, carried over from docs/assets/face-expressions.html.
---

# Lumi design

All rules for how Lumi looks and reads are here. What the screens contain is in [docs/app.md](docs/app.md). The file follows Google's [DESIGN.md format](https://github.com/google-labs-code/design.md): the YAML blocks are the values, the text says how to use them. Check it with `bunx @google/design.md lint DESIGN.md`.

## Overview

Lumi is a family's own assistant, running at home. The name comes from *lumen*, light. The app should feel like a part of the iPhone: calm, warm and plain. It follows Apple's [Human Interface Guidelines](https://developer.apple.com/design/human-interface-guidelines) and uses system controls, system colours and the system font. Two things are Lumi's own: one accent colour and the orb with a face.

The mockups `@docs/assets/mockup-dark.png` and `@docs/assets/mockup-light.png` show the look. [docs/app.md](docs/app.md) says where the app differs from them.

## Colors

```yaml
colors:
  primary: "#FFA18C"
  on-primary: "#3A1108"
  light:
    accent-text: "#A63B26"
  dark:
    accent-text: "#FFA98F"
  brand:
    cream: "#FFF6EE"
    apricot: "#FFCF9A"
    rose: "#EC5A88"
    night: "#2C181F"
  icon:
    background-end: "#FFDCCB"
    background-dark-end: "#120A0D"
    eye-start: "#2C1220"
    eye-end: "#5A2440"
    eye-light: "#FFF7E8"
```

- **Accent (`primary`, Peach):** a soft rose-orange. As a fill it is `AccentFill` with `OnAccent` on it. As text and tint it is `AccentColor`: `light.accent-text` in light and `dark.accent-text` in dark, which keeps 4.5:1. The three names are colour sets in `apple-app/Lumi/Assets.xcassets`.
- **Everything else is a system colour:** backgrounds, text, separators and destructive red come from SwiftUI's semantic styles, so light, dark and Increase Contrast work without values of our own.
- **Brand colours** (Cream, Apricot, Peach, Rose, Night) are for the icon, the orb and material outside the app. They are not backgrounds or text colours in the app.
- **Icon colours:** the background runs from Cream to `icon.background-end`, in dark from Night to `icon.background-dark-end`. The eyes run from `icon.eye-start` to `icon.eye-end` with a point of light in `icon.eye-light`.

## Typography

```yaml
typography:
  title-brand:
    fontFamily: Manrope
    fontSize: 34px
    fontWeight: 700
  large-title:
    fontFamily: SF Pro
    fontSize: 34px
    fontWeight: 400
  title:
    fontFamily: SF Pro
    fontSize: 28px
    fontWeight: 400
  headline:
    fontFamily: SF Pro
    fontSize: 17px
    fontWeight: 600
  body:
    fontFamily: SF Pro
    fontSize: 17px
    fontWeight: 400
  subheadline:
    fontFamily: SF Pro
    fontSize: 15px
    fontWeight: 400
  footnote:
    fontFamily: SF Pro
    fontSize: 13px
    fontWeight: 400
  caption:
    fontFamily: SF Pro
    fontSize: 12px
    fontWeight: 400
```

- **System font everywhere.** Code names a SwiftUI text style (`.body`, `.footnote`), never a size, except for the brand title below, so all text follows Dynamic Type. The sizes above are Apple's at the default text size, in points, for drawing mockups. Nothing is under 11 pt ([typography](https://developer.apple.com/design/human-interface-guidelines/typography)).
- **Manrope Bold** is the brand font: the wordmark "Lumi" and the welcome title, nothing else. In code it is `.custom("Manrope-Bold", size: 34, relativeTo: .largeTitle)`, and `Manrope-ExtraBold` with Bold Text. The app bundles it as `apple-app/Lumi/Fonts/Manrope.ttf` (SIL Open Font License, licence beside it).
- Codes that are typed or read out, such as the pairing code, are monospaced body text.

## Layout

- The screens and what is where are in [docs/app.md](docs/app.md#structure).
- iPhone in portrait. Standard SwiftUI lists, margins and spacing; no grid of our own.

## Elevation & Depth

Depth comes from the system's Liquid Glass, not from shadows of our own. Standard bars, tabs, sheets and toolbars [get the material automatically](https://developer.apple.com/documentation/technologyoverviews/adopting-liquid-glass). Use `.glassEffect()` inside a `GlassEffectContainer` only for the Mute and Chat buttons on Talk and the status pill. Glass is for controls and bars, [never for content](https://developer.apple.com/design/human-interface-guidelines/materials): no glass on bubbles, cards, chips or rows. Don't put backgrounds on system bars and don't stack glass on glass.

## Shapes

Controls keep the system's shapes. The one shape of our own is the orb, a circle. The app icon is a full square; the system cuts its corners.

## Motion

Everything uses the system's transitions, except the face on Talk, the one thing that moves on its own.

- **Expressions:** the eyes show what Lumi is doing, one at a time: Waiting, Hearing, Thinking, Searching, Working, Speaking, Asking, Saved, Interrupted, Confused, Dizzy, Muted and Asleep. Which one, and when an extra plays, is decided in LumiKit (`FaceLook`) from the voice socket's events, with time passed in, so it is tested; the view only draws it. Its comment holds the precedence when several hold at once: Asleep first, then Muted (also while reconnecting, as the state line says Muted), Dizzy, Interrupted, Hearing, Asking, Confused, Saved, Speaking, Searching, Working, Thinking, Waiting.
- **Extras** play once over Waiting, Thinking, Searching or Working, never over Hearing, Speaking or Asking: Peekaboo when the call is first ready, Nodding off after 60 s of Waiting without any event, Around the globe when a search runs longer than 6 s (once per search, dropped when the user starts speaking), Eye roll when a tool is declined, Wink when Undo is tapped on a memory chip. A trigger that comes while no extra may play is dropped, and an extra that Hearing interrupts ends: neither is played later from its middle. Over the top, Cross-eyed, Double take, Giggle and Shy need a signal about what was said, which the socket does not send, so only the debug gallery plays them.
- **Poses and timings** are those of `docs/assets/face-expressions.html`, which the owner approved; open it in a browser to see each one. Dizzy rolls once around, then rests half closed. Saved lasts 1.6 s, Interrupted 0.8 s before Hearing, Confused 2.6 s.
- Changes between expressions are movements, never cuts: each frame eases towards the new pose. Looking around and blinking have random intervals, never a fixed rhythm. The orb swells with the microphone's level while Hearing and pulses with the reply's while Speaking.
- **Reduce Motion:** each expression is its still pose, changed without animation; no looking around, blinking, swelling, pulsing or extras. The state is always also shown as text, and the face is hidden from VoiceOver.

## Voice & Content Strategy

- **Languages:** English and German, with the word list, are in [docs/app.md](docs/app.md#localization).
- **Terminology:** Memory, Reminder and Routine are three different things, see [docs/README.md](docs/README.md#conventions).
- **Punctuation:** typographic apostrophes (’) in every string; `check-strings.py` fails on a straight one.
- Button labels, destructive buttons, the AI notice and notification titles are in the table under Do's and Don'ts.

## Components

```yaml
components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
  button-secondary:
    textColor: "{colors.light.accent-text}"
  button-secondary-dark:
    textColor: "{colors.dark.accent-text}"
  app-icon:
    backgroundColor: "{colors.brand.cream}"
  app-icon-dark:
    backgroundColor: "{colors.brand.night}"
```

Components are the standard SwiftUI ones: bars, tabs, lists, menus, sheets and alerts. Don't draw your own.

- **Main button:** `.borderedProminent` with `AccentFill` and `OnAccent`, large. Other buttons are `.bordered` or plain.
- **Tab bar:** custom tab bars are not allowed. Talk is a standard tab with the [prominent role](https://developer.apple.com/documentation/swiftui/tabrole/prominent), which the system sets apart. Its symbol, also on a chat's Talk button, is Lumi's face, the template image `TalkFace`. The text field above the tab bar is the tab view's [bottom accessory](https://developer.apple.com/documentation/swiftui/view/tabviewbottomaccessory(content:)). Not tried yet: a text field in the accessory that changes with the screen. For now the chat has its own bar above the tab bar, and the overview has no "Ask Lumi" field.
- **Glass controls:** Mute, Chat and the status pill on Talk, and nothing else.

## Icon and Face

![The Lumi icon in its six appearances: default, clear light, tinted light, dark, clear dark, tinted dark](docs/assets/icon-appearances.png)

The mark is the orb with a face: a lit ball in dawn colours with two dark eyes that look slightly up. A face says "someone you talk to"; a waveform read as a recording app and a plain orb was not recognisable enough.

- **Icon:** `apple-app/Lumi/AppIcon.icon`, an [Icon Composer](https://developer.apple.com/documentation/Xcode/creating-your-app-icon-using-icon-composer) file. A cream background, the orb as a picture layer and the eyes as an SVG layer. Edit it in Icon Composer. The system adds the glass highlights and shadows. The ball's own shading is painted, which goes against the [guideline](https://developer.apple.com/design/human-interface-guidelines/app-icons) on painted lighting; the owner chose it for the 3D look.
- **Appearances:** the dark background and the grey values for clear and tinted are `fill-specializations` in `icon.json`. The background has no plain `fill`: with one, `ictool` 27.3 ignored the dark specialization.
- **Check a change** without a device, in `apple-app/`: `"/Applications/Xcode.app/Contents/Applications/Icon Composer.app/Contents/Executables/ictool" Lumi/AppIcon.icon --export-image --output-file out.png --platform iOS --rendition Default --width 1024 --height 1024 --scale 1`, also with `Dark`, `ClearLight`, `ClearDark`, `TintedLight` and `TintedDark`.
- **In the app:** the image `LumiFace` on the welcome screen, on Talk and in front of a chat's title (28 pt): the two icon layers without the background, cropped to the orb (the square from 182 to 842 of the 1024 canvas). On Talk the face is `LumiOrb`, the orb layer alone cropped the same way (180 pt), with the eyes drawn on it as shapes at the icon's position, size and colours, so they can move (see Motion). Make both again when the icon changes.
- **Wordmark:** "Lumi" in Manrope Bold.
- The face stands for Lumi wherever Lumi is shown as a party: the welcome screen, the Talk symbol, Talk, a chat's title and the Home briefing. The briefing is not built yet (it comes with Home, issue 113). In the chat list only the family thread shows it, beside the members: on every chat with Lumi it would be the same picture and tell nothing. It is not decoration and not on the launch screen ([branding](https://developer.apple.com/design/human-interface-guidelines/branding)).

## Do's and Don'ts

Check every new screen against these rules from the Human Interface Guidelines, and with Reduce Transparency, Reduce Motion, Increase Contrast, Dynamic Type and VoiceOver.

| Rule | In Lumi |
|---|---|
| A [tab bar](https://developer.apple.com/design/human-interface-guidelines/tab-bars) is for navigation, not actions | Talk is a place you go to, not a button that starts something |
| The tab bar stays visible. Only a modal view covers it | Threads, lists and routines keep the tab bar |
| Tab icons are filled | SF Symbols in their fill variant. Talk is Lumi's face, the template image `TalkFace`, because a waveform read as a recording app |
| A [pull-down menu](https://developer.apple.com/design/human-interface-guidelines/pull-down-buttons) holds actions and needs about three of them | Profile and Memories are not behind a `…` button. A chat's More menu starts with Delete alone, because a trash button beside the voice button would be tapped by mistake; further chat actions go there |
| [Color](https://developer.apple.com/design/human-interface-guidelines/color) fills one control per view | Talk, or the one main button of a modal screen. Everything else is plain |
| Tab labels and content backgrounds don't share a color | Your own chat bubbles are a soft tint, not the accent |
| Contrast is at least 4.5:1, or 3:1 from 18 pt or in bold ([accessibility](https://developer.apple.com/design/human-interface-guidelines/accessibility)) | See the accent values in Colors |
| A control's hit area is at least 44 × 44 pt ([buttons](https://developer.apple.com/design/human-interface-guidelines/buttons)) | Also check circles, chips and small icon buttons |
| System text styles, nothing under 11 pt ([typography](https://developer.apple.com/design/human-interface-guidelines/typography)) | All text follows Dynamic Type |
| A button label is a verb in title case. One or two prominent buttons per view | "Run Now", "Pair New Device" |
| A destructive button is never the prominent one and comes with Cancel ([alerts](https://developer.apple.com/design/human-interface-guidelines/alerts)) | "Cancel" next to "Delete List", never "Yes" and "No" |
| Every gesture also has a button | Back next to swipe back. What a swipe on a row does is also in its detail view |
| [AI](https://developer.apple.com/design/human-interface-guidelines/generative-ai): say it is AI and can be wrong, ask before significant actions, put undo next to the result | "Lumi is an AI and can make mistakes." on the welcome screen and in every thread, the delete confirmation, the Undo chips |
| A [notification](https://developer.apple.com/design/human-interface-guidelines/notifications) has no action that only opens the app, and its title is not the app name | The actions are in [reminders.md](docs/reminders.md#notifications) |
| Ask for a [permission](https://developer.apple.com/design/human-interface-guidelines/privacy) when the feature is first used. A screen before the system prompt has one button | The microphone is asked for at the first Talk, after one screen with "Continue" |
