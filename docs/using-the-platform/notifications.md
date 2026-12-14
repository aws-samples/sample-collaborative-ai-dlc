# Notifications

The bell in the header collects what happened for you while you were not looking: somebody mentioned you in a discussion, or replied in a thread of a space you belong to. It is on every page of the application, next to the user menu.

Notifications are kept on the server, so they are the same on every device and are there whether or not you were online when they were written. They are separate from the [notification events](notification-events.md) the platform can publish to other systems.

## The bell

The bell shows how many of your notifications are unread. Above 99 it shows `99+`; with none it shows no number. Screen readers hear the exact number, for example "Notifications, 120 unread".

The number is read again every 30 seconds while the tab is visible, and at once when you return to the tab. A hidden tab sends no request. When a refresh fails, the bell keeps the last number and shows no error.

## The panel

Select the bell, or press Enter or Space on it, to open the panel. Escape closes it and puts the focus back on the bell.

The panel lists your 20 most recent notifications, newest first. Each entry shows:

- what happened, for example "Ada Lovelace mentioned you" or "Ada Lovelace replied";
- for a mention or a reply, the start of the message;
- whether the entry is **Unread** or **Read**, the name of the space, and how long ago it happened.

**Load older notifications** adds the 20 that follow. **View all notifications** opens the Notifications page. While the panel is open, the list is refreshed every 30 seconds like the number on the bell.

## The Notifications page

The page at `/notifications` shows the same list with the same controls, with room for all of it. You can also reach it from the command palette (`Ctrl+K` or `Cmd+K`) by typing "Notifications" or "unread". The panel and the page show the same data: an entry you mark read in one is read in the other.

## Opening a notification

Selecting an entry takes you to what it is about and marks it read.

| Notification                          | Opens                                       |
| ------------------------------------- | ------------------------------------------- |
| A mention or a reply in a discussion  | the intent, with the discussion thread open |
| A question that waits for your answer | the intent, at that question                |
| A review that waits for your decision | the review page of that gate                |
| A request to join a space             | the **Members** tab of the space settings   |
| You were added to a space             | the space                                   |

Only mentions and replies are written today. The other kinds are shown and opened as above as soon as the platform starts to write them.

An entry of a kind this version does not know reads "You have a notification", shows the text that was stored with it, and has no link. An entry whose destination is not known has no link either. Both can still be marked read.

A thread that no longer exists opens the intent and says "Discussion not found". When a request to join a space has already been decided, the Members tab says "No access request is waiting"; a person who is not an Owner of the space reads "Only Owners can see access requests".

## How an entry becomes read

- **Open it.** Selecting an entry marks it read.
- **Mark as read**, next to each unread entry, marks that entry and leaves you where you are. When a newer reply has arrived in the same thread since the list was last refreshed, the entry changes to that reply and stays unread.
- **Mark all as read**, at the top of the list, marks every notification that is unread at that moment, including the ones the list has not loaded. A notification that arrives afterwards stays unread.

When a mark fails, a short message appears next to the control and the entry stays unread; try again.

Nothing makes an entry unread again by hand. There is one case where it happens by itself: replies of one thread share one entry per person. A newer reply replaces it, moves it to the top and makes it unread again. A mention always keeps its own entry.

## How long entries stay

A notification stays in the list, read or unread, until it expires: 30 days after it was written. For a reply entry, the 30 days start again with each newer reply. There is no way to delete or dismiss an entry before that.

## Privacy

You see your own notifications only. A notification is written for the members of the space at that time. Leaving the space later does not change or remove the entries you already have; opening such an entry follows the access rules of the space.

When a message is [redacted](discussions.md#moderation-redaction), its text is taken out of the notifications about it as well, usually at once and otherwise within a few minutes. The entry stays in the list and names the author only. One case is not covered: a reply entry of a person who was not mentioned in the message and has left the space since keeps the text until it expires.
