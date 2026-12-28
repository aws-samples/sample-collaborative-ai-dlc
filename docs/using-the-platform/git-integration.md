# Git and tracker integration

Connect repositories so agents can work on your code and open pull requests.
Connect issue trackers to start intents from existing work and send delivery
updates back to your team.

| Provider       | Repositories | Issue tracker |
| -------------- | ------------ | ------------- |
| GitHub         | Yes          | GitHub Issues |
| GitLab         | Yes          | GitLab Issues |
| Bitbucket      | Yes          | —             |
| Azure DevOps   | Azure Repos  | Azure Boards  |
| AWS CodeCommit | Yes          | —             |
| Jira Cloud     | —            | Jira projects |

## Selecting a code repository

When creating a space, choose a Git provider, connect your account if prompted,
and select repositories. A Space Owner confirms that the space may use the
connection. Add or change repositories later in **Space Settings → Repositories**.

GitHub supports your personal OAuth connection or the platform's GitHub App.
GitHub Enterprise Server and self-managed GitLab instances are available when
configured by your administrator.
If a provider is unavailable, ask your platform administrator to configure it.

Repositories appear as they load. Use **Load more repositories** to see more,
**Retry** after a temporary failure, or **Refresh** to start again. Retry keeps
your loaded results and selections. GitLab searches the provider for terms of
at least three characters; other searches filter the repositories already loaded.

### CodeCommit

CodeCommit uses access configured by your platform administrator; you do not
connect a personal account. Select from the repositories available to the
platform. If none appear after loading finishes, ask your AWS administrator
to grant access.

## Binding a tracker to a space

Open **Space Settings → Trackers** to add GitHub Issues, GitLab Issues,
Azure Boards or Jira projects. You can also enable the matching issue tracker
when creating a space. A space can use several trackers.

GitHub and GitLab use the repository's connection. Azure Boards uses a connected
Azure Repos project. For Jira, a Space Owner connects and delegates an account;
other members can then use the tracker without connecting their own accounts.

## Starting an intent from an issue

On **New Intent**, choose **Import from tracker** and select an issue or work
item. Its title, description and comments become the starting prompt, which
you can edit before continuing. See [attachment support](creating-intents.md#import-from-tracker)
for importing files.

The platform posts delivery links and merge confirmations back to the issue.
Once all delivery requests merge, GitHub and GitLab issues close automatically.
Jira and Azure Boards receive comments without changing the issue's state.

## Branches and reviews

The platform creates working branches and saves code changes during execution.
A new intent works on `<type>/aidlc-<title-slug>`, for example
`feat/aidlc-add-user-authentication`; the platform chooses the type (`feat`,
`fix`, `chore` or `hotfix`) when the intent starts. An intent that started on an
`aidlc/<title-slug>` branch keeps it. See
[Branches](../development/git-integration.md#branches) for the naming rules and
for the branch rules and CI filters to update when you upgrade.
The workflow determines how you review them:

- **Intent PR** opens a final pull or merge request when the work is complete.
- **PR per unit** lets you review individual units before the final request.
  CodeCommit supports the Intent PR strategy only.

Open review links from the intent. Use **Address feedback** to select review
comments and request a revision. If a unit request closes without merging or
only some repositories merge, the platform asks how to proceed.

## Check for pull requests

If a final request is missing, a Space Owner can choose **Check for pull requests**,
then **Open pull request** or **Retry opening pull request** when offered.
These actions use the saved changes. A repository with no changes shows
**No code changes to review**.

Follow the displayed guidance if publication needs attention. For interrupted
work, see [Recovering an intent](recovering-intents.md).

## Reconnecting

Use **Review connection**, **Reauthorize** or **Reconnect** when prompted.
A Space Owner may need to confirm repository access again or reconnect a
tracker. GitHub App and CodeCommit access are managed by the platform administrator.

Administrators can find configuration instructions in [Setup](../getting-started/setup.md#configure-provider-oauth-apps).
Implementation, migration and recovery details are in the
[Git integration reference](../development/git-integration.md).
