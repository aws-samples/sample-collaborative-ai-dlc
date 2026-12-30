# Real-time Collaboration

Everything in a space is live: intent progress, agent output, gates, and discussions stream to every connected member, and collaborative documents sync instantly with no conflicts.

## How it works

Two real-time fabrics work together:

- The **application WebSocket channel** delivers agent progress, stage events, gate notifications, and discussion messages on a per-intent channel — this is what makes the workbench and observability views live. A second, personal channel delivers your [notifications](notifications.md#toasts) on every page.
- **Yjs**, a conflict-free replicated data type (CRDT) library, powers collaborative document editing: every user has a local copy, changes merge automatically without conflicts, and concurrent edits to the same line are both preserved.

## Presence

Collaborative surfaces show who else is currently viewing or editing. Each user has a colored cursor and a name label. Discussions, questions, and reviews show a colored avatar with each person's initial; hover over it or focus it with the keyboard to see their full name. A person with several tabs open is listed once, and your own other tabs are not listed.

## Files and artifact references in discussions

In an intent discussion, use the paperclip button inside the left side of the message
field and choose **Documents** or **Images**. You can also drop files into the
composer or paste a clipboard image. Each file shows its upload progress and any error.
You can cancel or retry an upload. Send becomes available when every selected
file is ready, and a message can contain files without accompanying text.
Each message can include up to twenty file and artifact references.
Unsent text and files stay in the tab where you added them. Closing or refreshing
the tab discards the draft. Other tabs see the files once the message is sent.

Discussions support the same file formats as intent attachments,
including PDF, DOCX, XLSX, text, HTML, SVG and raster images. Each file can be
up to **5 MiB**. Each discussion has its own allowance of **20 sent files**
and **10 MiB combined**. Each draft has a separate **20-file / 10 MiB** upload limit.
Unsent files do not use the discussion’s allowance or another draft’s slots,
including drafts opened by the same person. Sending checks the space remaining
in the discussion. Removed files no longer count. Intent input
attachments have their existing separate allowance. [See intent attachment formats](creating-intents.md#attachments).

Sent files appear in message history. Click a PNG, JPEG, WebP or SVG image card to
open its preview, then use **Download** in the preview dialog to save it.
SVG previews display the image without running embedded scripts; opening the file URL
directly downloads it. Click other file cards, including HTML, to download them. Access is checked
when you request a preview or download. Download links expire after five minutes.
Revoked membership prevents new links from being issued. An existing link may
remain usable until it expires.

Choose **Share existing artifact** from the paperclip menu to select an artifact and its current or
archived version. The message pins that version and identifies newer or
unavailable versions when its card is opened or refreshed. Sharing preserves the
source artifact and its version history.

When you invoke Quorum, it receives the files and shared artifact versions from
unredacted messages in that discussion. Quorum can read the files and use the
runtime's document extraction tools. Its response reports files it could not
access or read. Discussion files remain separate from the intent's original
execution inputs.

Upload links last five minutes. Abandoned uploads become eligible for cleanup
after one day. Sent files remain available for the intent's lifetime. Redacting
a message revokes access through that message and deletes its uploaded files
when their final message reference is removed. Shared source artifacts are
preserved. Deleting an intent purges its discussion files and stored versions.
Cleanup failures retain durable records for retry, and a scheduled sweep runs
every fifteen minutes. S3 lifecycle expiry also removes abandoned staging objects
and unreferenced committed copies.

Discussion file sharing requires the updated API routes, discussion Lambda,
storage policies and runtime image. Deploy engine-data with the runtime when
that transport is enabled. Quorum requests containing files use a dedicated
runtime command so an older image cannot silently ignore the files. Existing
intents retain their pinned runtime environment. Using file context with Quorum
requires an environment revision containing this command.

Quorum discussion responses can run for up to five minutes, including file
reading and tool calls. A response that reaches its time limit reports a timeout;
retry or ask a more focused question.

The discussions Lambda allows ten minutes for setup, waiting, responding and
saving the answer. Older Lambdas allow five minutes; the runtime also accepts
these requests and shortens the response time so it can still save the answer.

## Access levels

Realtime access is **membership-scoped**: every WebSocket connection (both the
Yjs collaboration fabric and the application event channel) requires a
short-lived, HMAC-signed scope token that is only issued to members of the
space. The token is bound to your signed-in identity, covers exactly the
intent/space you requested, and expires after ten minutes — connections are
transparently refreshed while you remain a member. The token of your personal
notification channel covers your own identity only: nobody else can join it.

| Space role | Can read | Can post in discussions | Can redact discussion messages |
| ---------- | -------- | ----------------------- | ------------------------------ |
| Owner      | Yes      | Yes                     | Yes                            |
| Member     | Yes      | Yes                     | No                             |
| Viewer     | Yes      | No                      | No                             |
| Non-member | No       | No                      | No                             |

The server checks your stage permissions when you open or reconnect to a shared
answer, review, or stage document. An open editor reuses that decision for up to
30 seconds, then checks again on the next sync or save request. Read-only stage
editors request a sync every 30 seconds so newly granted access takes effect
without editing or reloading. Stage action controls also refresh every 30 seconds
while the tab is visible, and when you return to it. Offline edits
sync on reconnect only if you still have permission. Submitting an answer,
approving a review, or saving a document through the API checks your current
permissions on each request. See [Stage responsibilities](projects.md#stage-responsibilities).
