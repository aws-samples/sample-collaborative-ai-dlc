# Notifications

The bell in the header collects what happened for you while you were not looking: somebody mentioned you in a discussion or replied in a thread of a space you belong to, an agent asked a question you can answer, or an intent waits for a decision you can give. It is on every page of the application, next to the user menu.

Notifications are kept on the server, so they are the same on every device and are there whether or not you were online when they were written. They are separate from the [notification events](notification-events.md) the platform can publish to other systems.

## The bell

The bell shows how many of your notifications are unread. Above 99 it shows `99+`; with none it shows no number. Screen readers hear the exact number, for example "Notifications, 120 unread".

The number changes as soon as a notification reaches the open application (see [Toasts](#toasts)). It is also read again every 30 seconds while the tab is visible, and at once when you return to the tab. A hidden tab sends no request. When a refresh fails, the bell keeps the last number and shows no error.

## The panel

Select the bell, or press Enter or Space on it, to open the panel. Escape closes it and puts the focus back on the bell.

The panel lists your 20 most recent notifications, newest first. Each entry shows:

- what happened, for example "Ada Lovelace mentioned you", "Ada Lovelace replied" or "Question in “Checkout redesign”";
- the start of the text it is about: of the message for a mention or a reply, of the question or of what is to be decided for a [question or a gate](#questions-and-gates);
- whether the entry is **Unread** or **Read**, the name of the space, and how long ago it happened.

**Load older notifications** adds the 20 that follow. **View all notifications** opens the Notifications page. While the panel is open, the list is refreshed every 30 seconds like the number on the bell.

## Toasts

While you have the application open, a new notification also appears as a toast in the lower right corner, on whatever page you are. This is the **In-app** delivery channel. It is available on every platform and switched on for every kind of notification until you change it in your [notification settings](#notification-settings).

A toast shows what happened and the start of the text it is about, as the entry behind the bell does.

- **Open** takes you to what the notification is about and marks it read.
- **Dismiss** removes the toast. The notification stays unread behind the bell.
- A toast you leave alone goes away after 8 seconds. The notification stays unread behind the bell.

At most three toasts are shown at a time; a newer one takes the place of the oldest. A newer reply in a thread replaces the toast of the earlier reply of that thread. Every tab you have open shows the toast.

A toast is a hint and not a record: one that you missed, or that could not reach your browser, is not shown again. The notification itself is behind the bell in every case.

## Browser push

Browser push brings a notification to you while the application is closed: as a notification of your browser on a computer, and as a notification of the device on a phone or tablet. This is the **Browser push** delivery channel. It is available once a Platform Admin has [set it up](platform-settings.md#browser-push), and you turn it on yourself in each browser and on each device you want to be reached on.

### Turning it on

Open **Account settings → Browser push** and select **Turn on for this device**. The browser asks whether the site may send you notifications; allow it. The card then says **On for this device** and lists the device, for example "Chrome on macOS".

- **Computer.** Chrome, Edge, Firefox and Safari have push. The browser shows the notification also while no tab of the application is open; most browsers have to be running for that.
- **Android.** Turn it on in the browser, or in the application once you installed it from the browser menu.
- **iPhone and iPad.** Push exists only for the application on the Home Screen, from iOS and iPadOS 16.4 on. In Safari, open the Share menu and choose **Add to Home Screen**, open the application from there, and turn push on in it. In a browser tab the card explains this instead of offering the button.
- **Blocked notifications.** If the browser was told to block notifications for the site, the card says so. Allow them in the site settings of the browser, then turn push on.

Until a Platform Admin has set browser push up, the card says so and offers nothing.

### What a push notification shows

It shows what the toast shows: what happened and the start of the message, of the question or of what is to be decided. The browser or the device shows it, so it can appear on a lock screen, depending on the notification settings of the device.

Selecting it opens the application at what the notification is about and marks it read. When your session has ended in the meantime, the application asks you to sign in first and then opens it. A newer reply in a thread takes the place of the push notification of the earlier reply of that thread.

While you have the application open, you get the toast and the push notification.

Which kinds of notification arrive as push is chosen in your [notification settings](#notification-settings), per kind. Browser push is selected for every kind until you change it, and nothing arrives before you turned it on for a device.

### Your devices

The card lists the devices you have push turned on for, ten at most.

- **Turn off for this device** ends push in the browser you are using.
- **Remove** ends it on another device, for example one you no longer use.
- **Signing out** turns push off in the browser you sign out of, so that your notifications are not shown to the next person who uses it. Turn it on again after you signed in. A session that ends by itself leaves push on. When another person signs in in the same browser, your push ends there.

A browser can drop its registration by itself, for example when you clear the data of the site. The application registers it again the next time you open it. A device that is gone for good disappears from the list with the next notification that cannot be delivered to it.

Like a toast, a push notification is a hint and not a record. A device that is offline gets it when it is back within a day, and not after that. The notification itself is behind the bell in every case.

## The Notifications page

The page at `/notifications` shows the same list with the same controls, with room for all of it. You can also reach it from the command palette (`Ctrl+K` or `Cmd+K`) by typing "Notifications" or "unread". The panel and the page show the same data: an entry you mark read in one is read in the other.

## Opening a notification

Selecting an entry takes you to what it is about and marks it read.

| Notification                         | Opens                                                     |
| ------------------------------------ | --------------------------------------------------------- |
| A mention or a reply in a discussion | the intent, with the discussion thread open               |
| A question                           | the intent, with that question selected                   |
| A gate                               | the gate itself: the review of the stage, or the decision |

Each kind of notification is registered on the platform with its name, its text and the place it leads to. Mentions, replies, questions and gates are the four kinds today; [Notification settings](#notification-settings) lists every registered kind.

An entry of a kind this version does not know reads "You have a notification", shows the text that was stored with it, and has no link. An entry whose destination is not known has no link either. Both can still be marked read.

A thread that no longer exists opens the intent and says "Discussion not found". A question that somebody answered in the meantime opens the intent as it is now. A gate that no longer waits opens a page that says so and, when somebody answered it, who did.

## Questions and gates

An intent stops and waits for a person in two cases, and each is a kind of notification of its own:

- **Questions**: an agent asks a question and needs an answer to go on. The entry reads "Question in “<title of the intent>”" and shows the start of the question. When the agent asks several questions at once, there is one entry for all of them: it reads "3 questions in “<title of the intent>”" and shows the start of the first.
- **Gates**: the intent waits for a review, an approval or another decision, for example the review of a stage, the confirmation of a plan, or what to do after a unit failed. The entry reads "Decision needed in “<title of the intent>”" and shows the start of what is to be decided. Opening it leads straight to the review of the stage, or to the decision with its choices.

You get the notification when you are one of the people who can give the answer: the people whose answer or decision the platform accepts. **Who can act?** on the question or the gate shows who they are.

- **Business roles are not enforced** in the space: every Owner and every Member. A Viewer cannot answer and is not notified.
- **Business roles are enforced**: the people whose business role lets them decide for the stage. They are its Decision Makers; when nobody is assigned as one, its Contributors; when neither is assigned, the Owners of the space. For a stage without a role mapping, including on older intents, they are every Owner and every Member. When Collab asks what to do after several units failed, they are the Owners and the Members who can decide for every affected stage.

[Stage responsibilities](projects.md#stage-responsibilities) describes these rules and where a Space Owner sets them. Somebody who can edit the shared draft of a stage and cannot decide is not notified. Neither is the person who started the intent, unless they are among the people above.

A question is announced once the intent has stopped to wait for it, which takes about 12 seconds from the moment the agent asked. An answer that is given within that time lets the agent go on, and nobody is notified. A gate is announced as soon as it opens.

What these notifications do not do:

- **They are not taken back.** When somebody else answers, or the intent is rewound or cancelled, your entry stays in the list as it is, unread until you read it. Opening a question then shows the intent as it is now; opening a gate says that it is no longer pending.
- **They are sent once, to the people who could answer at that moment.** Somebody who gets the role or joins the space later is not notified about a question that is already open, and there is no reminder for one that stays open.
- **They can be missing.** The notification is sent next to the work of the intent and never holds it up: when it cannot be sent, the intent waits all the same and shows the question on its page.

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
- **The channels** of a kind that is switched on are the delivery channels you want it on besides the bell. Only configured channels that are ready for your account can be selected.

The platform currently delivers notifications through:

- **In-app**: [toasts](#toasts) in the open application. Clear it for a kind to get that kind without a toast.
- **Browser push**: [notifications of your browser or device](#browser-push), also while the application is closed. It can be selected once a Platform Admin has set it up, and it reaches the devices you turned it on for.
- **Slack**: a message from the Slack app to your linked Slack account, as described below.
- **Microsoft Teams**: a message from the Teams bot to your linked Microsoft account, in your chat with the bot, as described below.

A kind with no channel selected is behind the bell only.

A Platform Admin must first [connect a Slack workspace](../getting-started/setup.md#configure-slack-notifications).
Then, in **Account settings → Slack**, select **Sign in with Slack** and approve
access with your account in that workspace. Slack verifies your identity; there
is no username to enter. Once linked, the **Slack** checkbox appears under each
kind in **Notifications**. Choose which kinds should use Slack and select
**Save notifications**.

**Unlink** removes your Slack account link and hides the Slack checkboxes.
Your saved choices remain, so linking again restores them. An administrator
disconnecting Slack also makes it unavailable without erasing your link or
choices. If the administrator changes the workspace or app, sign in again.

A Slack message to you says what happened and where, and whether it waits for you:

- A **mention** or a **reply** names the person, the intent and what the thread
  is about, and holds the message itself.
- A **question** says _Waiting for your answer_ and lists every question with its
  options. A **gate** says _Waiting for your decision_ and holds its prompt.

Messages about one discussion share a Slack thread for a week: the first one is in
your conversation with the app, later ones are below it. After that a new message
starts a new thread.

When a question or gate is answered, or its run is cancelled or rewound, its
messages change to say so and who answered, for you and in the channel of the
space. A message about a gate that already ended is not sent.

Long texts are cut; the link opens the rest. Mentions, replies, questions and
gates use your saved choices. Questions and gates reach the people who can answer
them. Opening the link still requires access to the space.

**Reply** under a mention or a reply opens a form in Slack. Your reply is posted
to the discussion under your name, as if you had written it in the platform, and
the app confirms it in the thread of the message. If it could not be posted, the
app says why and gives your text back. Viewers have no **Reply** button, and it
appears only after a Platform Admin has
[turned on replies](../getting-started/setup.md#let-people-reply-from-slack).

If a Platform Admin turned on typed replies, you can also write in the Slack
thread of a discussion: what you type there is posted as your reply. Anything else
you write to the app is not posted, and the app says so. Editing or deleting your
Slack message does not change the discussion, and files cannot be sent this way.

**Answer** under a question, and **Decide** under a gate, open a form as well. The
answer is recorded under your name and the run continues, exactly as when you
answer in the platform, and only if you may decide on that gate. If somebody else
answered first, or the run was stopped, the app says so and changes nothing.

Some gates have only a link, because their page shows what you need to decide: a
review with findings, a gate with other choices than approving or requesting
changes, and questions that are too long for a Slack form. Files can be added in
the platform only. Read the documents before you approve: Slack does not show them.

Space posts are separate, and hold a short excerpt only, because a channel can
have readers who are not members of the space. An Owner can select gates, questions and new members
in **Space Settings → Notifications**. A shared event posts once to the saved
channel, even when several members receive personal notifications.
[Add the Slack app to that channel](projects.md#notifications) first, including
private channels: open **Channel information → Agents and applications → Add**
in Slack and select the connected app.

Delivery is best effort. A refused or unconfirmed message is logged; an
uncertain Slack response is not retried because the message may already have
been posted. Personal notifications remain in the inbox. Messages already
sent to Slack are not changed when their source is later redacted.

A Platform Admin can also [connect a Microsoft Teams bot](../getting-started/setup.md#configure-microsoft-teams-notifications).
Then, in **Account settings → Microsoft Teams**, select **Connect Microsoft
Teams** and sign in with your work Microsoft account. Microsoft verifies who
you are; there is nothing to type. The card shows your name and **Linked**
once the account is connected, and **Unlink** removes the link and keeps your
notification choices. If the administrator connects a bot of another app or
tenant, the card shows **Not linked**: connect again. A guest of the tenant of
the bot can connect too. If your organization has to approve the app first,
the page asks you to turn to your Microsoft administrator.

Once your account is linked, the **Microsoft Teams** checkbox appears under
each kind in **Notifications**, not selected. Choose which kinds should use
Teams and select **Save notifications**. The bot then sends a short summary,
an excerpt when one is available, and an **Open in AI-DLC** button to your
chat with the bot in Teams. The Teams app of the bot must be installed for
you: if your messages do not arrive, ask your Teams administrator to install
it for you, or add it yourself in Teams. A Platform Admin can check in the
logs why a message was refused (see
[Microsoft Teams setup](../getting-started/setup.md#set-up-the-microsoft-side)).
**Unlink** hides the Teams checkboxes and keeps your choices, as for Slack.
A Space Owner can also save a
[Teams channel for the space](projects.md#notifications), and the selected
notifications of the space are posted there.

A change applies from the next notification on. Switching a kind off leaves the entries you already have in the list until they expire, and switching it on again does not bring back what happened in between. Each message gives you one kind of notification: when a message mentions you while mentions are switched off, you get no entry for it, also not as a reply.

Your settings are yours alone and apply to every space. **Save notifications** stores them; a save that fails says so and keeps what you chose on screen.

Shared-channel choices belong to [Space Settings → Notifications](projects.md#notifications).
They cover gates, questions and new space members, and all start off. They do
not change your personal preferences. As in personal settings, each kind has
a switch and delivery-channel choices. The space's destinations are saved in
separate cards. The three kinds stay visible but disabled until an administrator
connects a provider. That provider then appears as a delivery choice and a
destination card. A saved space destination is needed for delivery. Disconnecting
Slack preserves these choices for reconnection. If the administrator connects
a different workspace, update the saved channel ID to a channel in that workspace.

## Privacy

You see your own notifications, your own notification settings and your own devices only. A notification is written for the members of the space at that time. A question or a gate notifies only the people who can answer it, and its entry, toast and push notification show the start of its text. When you are removed from a space, your notifications about that space are removed as well. A push notification is encrypted for your browser: the push service of the browser vendor passes it on and cannot read it.

When a message is [redacted](discussions.md#moderation-redaction), its text is taken out of the notifications about it as well, usually at once and otherwise within about 20 minutes. The entry stays in the list and names the author only. A push notification that was sent before the redaction is not changed: the device shows the text until the notification is dismissed there.
