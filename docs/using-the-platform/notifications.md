# Notifications

The bell in the header collects what happened for you while you were not looking: somebody mentioned you in a discussion, or replied in a thread of a space you belong to. It is on every page of the application, next to the user menu.

Notifications are kept on the server, so they are the same on every device and are there whether or not you were online when they were written. They are separate from the [notification events](notification-events.md) the platform can publish to other systems.

## The bell

The bell shows how many of your notifications are unread. Above 99 it shows `99+`; with none it shows no number. Screen readers hear the exact number, for example "Notifications, 120 unread".

The number changes as soon as a notification reaches the open application (see [Toasts](#toasts)). It is also read again every 30 seconds while the tab is visible, and at once when you return to the tab. A hidden tab sends no request. When a refresh fails, the bell keeps the last number and shows no error.

## The panel

Select the bell, or press Enter or Space on it, to open the panel. Escape closes it and puts the focus back on the bell.

The panel lists your 20 most recent notifications, newest first. Each entry shows:

- what happened, for example "Ada Lovelace mentioned you" or "Ada Lovelace replied";
- for a mention or a reply, the start of the message;
- whether the entry is **Unread** or **Read**, the name of the space, and how long ago it happened.

**Load older notifications** adds the 20 that follow. **View all notifications** opens the Notifications page. While the panel is open, the list is refreshed every 30 seconds like the number on the bell.

## Toasts

While you have the application open, a new notification also appears as a toast in the lower right corner, on whatever page you are. This is the **In-app** delivery channel. It is available on every platform and switched on for every kind of notification until you change it in your [notification settings](#notification-settings).

A toast shows what happened and, for a mention or a reply, the start of the message.

- **Open** takes you to what the notification is about and marks it read.
- **Dismiss** removes the toast. The notification stays unread behind the bell.
- A toast you leave alone goes away after 8 seconds. The notification stays unread behind the bell.

At most three toasts are shown at a time; a newer one takes the place of the oldest. A newer reply in a thread replaces the toast of the earlier reply of that thread. Every tab you have open shows the toast.

A toast is a hint and not a record: one that you missed, or that could not reach your browser, is not shown again. The notification itself is behind the bell in every case.

## The Notifications page

The page at `/notifications` shows the same list with the same controls, with room for all of it. You can also reach it from the command palette (`Ctrl+K` or `Cmd+K`) by typing "Notifications" or "unread". The panel and the page show the same data: an entry you mark read in one is read in the other.

## Opening a notification

Selecting an entry takes you to what it is about and marks it read.

| Notification                         | Opens                                       |
| ------------------------------------ | ------------------------------------------- |
| A mention or a reply in a discussion | the intent, with the discussion thread open |

Each kind of notification is registered on the platform with its name, its text and the place it leads to. Mentions and replies are the two kinds today; [Notification settings](#notification-settings) lists every registered kind.

An entry of a kind this version does not know reads "You have a notification", shows the text that was stored with it, and has no link. An entry whose destination is not known has no link either. Both can still be marked read.

A thread that no longer exists opens the intent and says "Discussion not found".

## How an entry becomes read

- **Open it.** Selecting an entry marks it read.
- **Mark as read**, next to each unread entry, marks that entry and leaves you where you are. When a newer reply has arrived in the same thread since the list was last refreshed, the entry changes to that reply and stays unread.
- **Mark all as read**, at the top of the list, marks every notification that is unread at that moment, including the ones the list has not loaded. A notification that arrives afterwards stays unread.

When a mark fails, a short message appears next to the control and the entry stays unread; try again.

Nothing makes an entry unread again by hand. There is one case where it happens by itself: replies of one thread share one entry per person. A newer reply replaces it, moves it to the top and makes it unread again. A mention always keeps its own entry.

## How long entries stay

A notification stays in the list, read or unread, until it expires. A Platform Admin sets the period in [Platform Settings](platform-settings.md#notifications): from 7 to 90 days, and 30 days unless it was changed. For a reply entry, the period starts again with each newer reply. There is no way to delete or dismiss an entry before that.

A change of the period applies to the notifications written after it. An entry that already exists keeps the expiry it was written with.

## Notification settings

**Account settings → Notifications** lists every kind of notification the platform can write, with a short description of what it tells you about.

- **The switch** of a kind says whether you get that kind at all. A kind that is switched off is not written for you: it does not appear behind the bell, is not counted there, and reaches you on no delivery channel. Every kind is switched on until you change it.
- **The channels** of a kind that is switched on are the delivery channels you want it on besides the bell. Only the channels the platform has set up can be selected.

**In-app** is the one channel today: [toasts](#toasts) in the open application. It is selected for every kind until you change it. Clear it for a kind to get that kind behind the bell only, without a toast.

A Platform Admin can now [connect a Slack workspace](../getting-started/setup.md#configure-slack-notifications).
This sets up the platform connection. Personal Slack messages and space channel
delivery are not implemented yet, so Slack does not appear among personal choices.

A change applies from the next notification on. Switching a kind off leaves the entries you already have in the list until they expire, and switching it on again does not bring back what happened in between. Each message gives you one kind of notification: when a message mentions you while mentions are switched off, you get no entry for it, also not as a reply.

Your settings are yours alone and apply to every space. **Save notifications** stores them; a save that fails says so and keeps what you chose on screen.

## Privacy

You see your own notifications and your own notification settings only. A notification is written for the members of the space at that time. When you are removed from a space, your notifications about that space are removed as well.

When a message is [redacted](discussions.md#moderation-redaction), its text is taken out of the notifications about it as well, usually at once and otherwise within about 20 minutes. The entry stays in the list and names the author only.
