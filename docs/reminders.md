# Reminders and lists

Reminders live in Lumi, not in Apple Reminders, for full control over voice, sharing and Live Activities. A list item is a reminder without a due time.

- **By text or voice:** everything the Reminders view can do, including moving, deleting and managing lists. See [tools.md](tools.md).
- **Scope** comes from the list, `family` or private. Everyone has a private default list, used when no list is named. The rules in [memory.md](memory.md#family-or-private) apply.
- **Assigning** to someone else is only possible in family lists. Otherwise they'd be alerted about something they can't open.
- **Times:** the model gets the current local time and time zone with each message and returns an ISO date-time. The server checks it. "Tomorrow morning" without a time means 08:00, and Lumi says the time it chose.
- **Repeats:** daily, weekly on given days, monthly, yearly. Calculate the next occurrence in the reminder's time zone, so 07:30 stays 07:30 across daylight-saving changes.

## Reference code

[`hyprsh/slk`](https://github.com/hyprsh/slk) already sends APNs alerts and Live Activities from Bun. Start from [`host/push.ts`](https://github.com/hyprsh/slk/blob/main/host/push.ts), [`host/live.ts`](https://github.com/hyprsh/slk/blob/main/host/live.ts), their tests and `ios/Widgets`. It documents one trap: iOS may withhold a Live Activity's update token, for example after a force-quit. The server then cannot update or end that activity, so the app must also end outdated ones when it opens.

## Scheduler

The server checks once per second for due reminders using an index on `due_at`. It sets `notified_at` and adds rows to `push_queue` in one transaction, so a restart neither loses nor repeats one. After downtime, it sends overdue reminders once and marks them as late. The same loop starts due [routines](routines.md).

## Notifications

The server sends all alerts through APNs. The device needs internet, but not Tailscale.

| Topic | Rule |
|---|---|
| Connection | Token authentication with a `.p8` key over HTTP/2. `slk` uses Bun's experimental `fetch` option `protocol: "http2"`. `node:http2` is the fallback |
| Provider token | ES256. Reuse it for 50 minutes: Apple rejects tokens older than an hour and too-frequent new ones |
| Environment | Store `sandbox` or `production` with each device token. Xcode builds use sandbox, TestFlight uses production |
| Urgency | `time-sensitive` for due reminders, normal for family updates |
| Privacy | Encrypt title and text with a key for each device. A [notification service extension](https://developer.apple.com/documentation/usernotifications/modifying-content-in-newly-delivered-notifications) decrypts them. If it fails, the user sees a generic "Reminder" |
| Actions | Done, Snooze 10 minutes, Tomorrow. These need the server, so without Tailscale the app stores them and retries. Each has an ID so a retry does nothing twice |
| Multiple devices | Send to all of the user's devices. Completing on one removes the alert on the others when possible. iOS limits background pushes, so the app also cleans up when opened |
| Bad tokens | Delete on status 410, `Unregistered` and `BadDeviceToken` |

APNs is [best effort](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns) and stores only one waiting notification per app for an offline device. On launch, the app always loads due reminders from the server.

For things that must not be missed, [AlarmKit](https://developer.apple.com/documentation/alarmkit) alarms run on the device and break through silent mode and Focus. Offer this later as "Wake me" or "Important", together with timers.

## Live Activities

| Activity | Started by |
|---|---|
| 1. Voice session: state, mute, end | App, locally |
| 2. Upcoming reminder, from about 30 minutes before | Server, push-to-start |

Build them in this order, on iOS first and then macOS. On the Mac they appear in the menu bar. A Mac can also show activities from a paired iPhone, so check that one reminder doesn't appear twice.

Limits from [Apple](https://developer.apple.com/documentation/activitykit/displaying-live-data-with-live-activities):
- Active for at most 8 hours, then up to 4 more on the Lock Screen. Don't use one for "tomorrow at 7:30".
- 4 KB of data in total, and no network access from the activity.
- Frequent high-priority pushes are limited. Let the system draw countdowns with `Text(timerInterval:)` instead of sending updates.
- Push tokens change. Store updates from `pushToStartTokenUpdates` and `pushTokenUpdates`.
- A service extension only handles alert notifications, so assume Live Activity content is **not encrypted** by us. Send a neutral title by default.
- APNs headers: `apns-push-type: liveactivity`, topic `<bundle-id>.push-type.liveactivity`.

Live Activities need to support the Lock Screen and every Dynamic Island size.
