<div align="center">

<img src="src-tauri/icons/app.svg" alt="Bmail logo" width="96" height="96">

# Bmail

**Local, read-only email backups for Windows.**<br>
Keep a complete copy of your Gmail, Zoho, iCloud Mail and IMAP mailboxes as standard `.eml` files on your own disk.<br>
**New:** ask your saved email questions with AI, and see who is waiting for your reply, with indexing and search running privately on your PC.

[![Latest release](https://img.shields.io/github/v/release/ayusht9/bmail?label=release&color=35bca6)](https://github.com/ayusht9/bmail/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/ayusht9/bmail/total?color=35bca6)](https://github.com/ayusht9/bmail/releases)
[![License: MIT](https://img.shields.io/github/license/ayusht9/bmail?color=103d43)](LICENSE)
[![Platform: Windows x64](https://img.shields.io/badge/platform-Windows%20x64-103d43?logo=windows)](docs/WINDOWS.md)
[![Built with Tauri 2](https://img.shields.io/badge/built%20with-Tauri%202-24c8db?logo=tauri&logoColor=white)](https://tauri.app)
[![Website](https://img.shields.io/github/actions/workflow/status/ayusht9/bmail/pages.yml?branch=main&label=website)](https://ayusht9.github.io/bmail/)

[**Download for Windows**](https://github.com/ayusht9/bmail/releases/latest) ·
[Website](https://ayusht9.github.io/bmail/) ·
[Release notes](RELEASES.md) ·
[Documentation](#documentation)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/home-dark.png">
  <img src="docs/images/home.png" alt="Bmail showing an inbox with the mail list and reading pane" width="900">
</picture>

</div>

## Features

| Feature | What it does |
|---|---|
| 🤖 **Ask your email with AI** | Connect Claude Desktop, Claude Code or any MCP client and ask questions like *"What did Sam say about quarterly planning?"*. Search combines keywords and meaning, runs on your PC, and stays current as backups add mail. [Learn more](#ask-your-email-with-ai-mcp) |
| 📈 **Insights** | See who emails you most, your most discussed topics, mail sorted into Work, Personal, Newsletter, Marketing, OTP and more, and the messages still **awaiting your reply**. [Learn more](#insights) |
| 🛡️ **Read-only and private** | Bmail only reads from your mail server. It never deletes, moves or flags messages. Credentials are encrypted with Windows, and no hosted service is involved. |
| 📁 **Standard `.eml` files** | Messages and attachments are saved in a portable format that other mail apps can open. Any folder can be exported as a ZIP archive. |
| 🔎 **Browse and search** | A built-in reader with sortable, resizable columns and isolated, sanitized HTML. Press <kbd>Ctrl</kbd>+<kbd>K</kbd> to search by sender, folder, date range or backup status. |
| ⏰ **Scheduled and incremental** | Back up on a Windows schedule. New-mail checks fetch only what's missing, and every backup can be paused, resumed or stopped. |
| ☁️ **Optional cloud copies** | Copy verified backups to Google Drive, Dropbox or your iCloud Drive folder. This is off until you turn it on. |
| 📊 **Coverage you can check** | Statistics compare your local copy with the full mailbox, so you can see exactly what has been saved. |
| 👥 **Multiple accounts** | Each mailbox gets its own isolated backup folder, settings and history. |
| 🌗 **Light and dark themes** | Follows your Windows theme, or choose one yourself. |

### Works with

| Mailbox | Status |
|---|---|
| <img src="src/assets/providers/gmail.svg" width="16" height="16" alt=""> Gmail | ✅ Supported |
| <img src="src/assets/providers/zoho.svg" width="16" height="16" alt=""> Zoho Mail | ✅ Supported |
| <img src="src/assets/providers/icloud.svg" width="16" height="16" alt=""> iCloud Mail | ✅ Supported ([setup](docs/ICLOUD.md)) |
| <img src="src/assets/providers/mail-server.svg" width="16" height="16" alt=""> Other IMAP servers | ✅ Supported |
| <img src="src/assets/providers/outlook.svg" width="16" height="16" alt=""> Outlook | 🚧 Coming soon ([notes](docs/OUTLOOK.md)) |

<sub>Provider names and logos are trademarks of their respective owners and don't imply endorsement.</sub>

## Screenshots

<table>
  <tr>
    <td width="50%"><img src="docs/images/search.png" alt="Search dialog finding an invoice email"><br><sub><b>Search</b> mail, settings and features with <kbd>Ctrl</kbd>+<kbd>K</kbd></sub></td>
    <td width="50%"><img src="docs/images/backup.png" alt="Backup tab with folder selection, date range, filters and after-backup options"><br><sub><b>Backup</b> with folder, date and filter selection</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/images/scheduler.png" alt="Scheduler tab with a daily backup at 02:00"><br><sub><b>Scheduler</b> for automatic daily or weekly backups</sub></td>
    <td width="50%"><img src="docs/images/activity.png" alt="Activity tab listing past backup runs and details"><br><sub><b>Activity</b> showing every run and its details</sub></td>
  </tr>
</table>

<sub>Screenshots use fictional data. Regenerate them with `npm.cmd run build` and then `npm.cmd run screenshots` (requires Microsoft Edge).</sub>

## Getting started

1. Download the latest `Bmail_x.y.z_x64-setup.exe` from [Releases](https://github.com/ayusht9/bmail/releases/latest) and install it for your Windows user. The backup runtime is included, and WebView2 is downloaded if it's missing.
2. Add a mailbox. For most providers you'll need an **app password**, which you can create in your mail account's security settings.
3. Pick the folders to back up and where to store them, then start a backup.
4. Optionally, turn on a schedule or a cloud copy.

> [!WARNING]
> The installer isn't code-signed yet, so Windows SmartScreen, Smart App Control or organizational policies may warn about it or block it. Each release includes a SHA-256 checksum for verifying the download.

> [!NOTE]
> Updates are installed manually with the setup executable. Bmail never checks for or installs updates on its own. Keep your application data when upgrading.

## Running with Docker

Bmail can also run as a web app in Docker and is then available at `http://localhost:3000`. Mount your Bmail data folder at `/data`. If you mount the desktop app's folder (`%LOCALAPPDATA%\Bmail`), Docker and the desktop app share the same accounts, settings and backups.

**PowerShell**

```powershell
docker pull ayusht9/bmail:latest
docker rm -f bmail
docker run -d --name bmail -p 3000:3000 -v "$env:LOCALAPPDATA\Bmail:/data" ayusht9/bmail:latest
```

**Command Prompt (cmd.exe)**

```cmd
docker pull ayusht9/bmail:latest
docker rm -f bmail
docker run -d --name bmail -p 3000:3000 -v "%LOCALAPPDATA%\Bmail:/data" ayusht9/bmail:latest
```

**Docker Compose**: `docker compose up -d --build` builds from source and mounts `%LOCALAPPDATA%\Bmail` (or `./bmail-data/Bmail` if `LOCALAPPDATA` isn't set).

To build the image from source instead of pulling it, run `docker build -t ayusht9/bmail:latest .` in the repository root, then use the `docker run` command above without `docker pull`.

> [!IMPORTANT]
> Run backups from only one app at a time, either Docker or the desktop app. Both use the same backup folder.

> [!NOTE]
> Older Bmail versions on Windows saved file paths with `\`. The Docker version reads these paths correctly. If an older Docker image reports *"Some retained local files are missing or damaged"* on a backup made on Windows, pull or build the latest image. Your emails are not lost.

## Insights

The **Insights** tab summarizes your saved mail, computed on your computer from the local search index:

- **Awaiting your reply:** recent mail from people, sent to you, that asks a question or makes a request and has no later reply from you. Click one to open it.
- **Top senders** and **mail received per month**.
- **Categories:** Work, Personal, Marketing, Newsletter, OTP & security, Finance & orders, Notifications and Social. Mail is sorted by transparent local rules that use mailing-list headers, the sender and the subject.
- **Most discussed topics** and **busiest conversations.**

<table>
  <tr>
    <td width="50%"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/insights-dark.png"><img src="docs/images/insights.png" alt="Insights tab with headline numbers and three emails awaiting a reply"></picture><br><sub><b>Awaiting your reply</b> with the reason each email was flagged</sub></td>
    <td width="50%"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/insights-charts-dark.png"><img src="docs/images/insights-charts.png" alt="Insights charts for top senders, categories, topics and busiest conversations"></picture><br><sub><b>Top senders, categories and topics</b> from your saved mail</sub></td>
  </tr>
</table>

## Ask your email with AI (MCP)

Bmail includes an MCP server that lets assistants such as Claude Desktop or Claude Code search your saved mail and answer questions about it, for example *"Summarize the lease renewal discussion with Harbor Homes"*.

- **Private.** Indexing and search run locally, with keyword search (SQLite FTS5) plus a small offline embedding model. Email content is never sent anywhere for indexing.
- **Always current.** New mail is indexed automatically after each backup.
- **Read-only.** The tools are `search_emails`, `get_email`, `get_thread`, `mailbox_status` and `refresh_index`.

**Desktop (Claude Code):**

```cmd
claude mcp add bmail -- "%LOCALAPPDATA%\Bmail\engine\node.exe" "%LOCALAPPDATA%\Bmail\engine\mcp-server.cjs"
```

**Docker:** connect to `http://localhost:3000/mcp` using the bearer token in `mcp-token.txt`.

See [docs/MCP.md](docs/MCP.md) for Claude Desktop setup, Docker details and privacy notes.

## Documentation

| Guide | What's inside |
|---|---|
| [Windows setup and development](docs/WINDOWS.md) | Installing, building and the native runtime |
| [Backup engine](docs/BACKUP-README.md) | How backups are stored and verified |
| [Scheduler and preferences](docs/SCHEDULER.md) | Schedules, notifications and history |
| [Backup statistics](docs/STATS.md) | Mailbox coverage checks |
| [Ask your email (MCP)](docs/MCP.md) | AI search and answers over saved mail |
| [iCloud](docs/ICLOUD.md) | iCloud Mail and iCloud Drive folder copies |
| [Google Drive](docs/GOOGLE-DRIVE.md) | Cloud backup and setup |
| [Dropbox](docs/DROPBOX.md) | Cloud backup and public app registration |
| [Outlook](docs/OUTLOOK.md) | Integration notes (not yet available) |
| [Contributing](CONTRIBUTING.md) | Code map and contribution guide |

<details>
<summary><b>How mail metadata and background updates work</b></summary>

<br>

Bmail keeps a disposable SQLite metadata index at `<backup directory>/.cache/mail-metadata.db`.
It contains message headers, folder identity, backup status and local file references; email bodies
and attachments stay in the existing `.eml` files. Sorting, search, counts and pagination use this
index. Locale-aware sort orders are computed once per changed metadata snapshot and reused by
indexed database queries. The manifest and JSON server index remain the recovery sources.
The database is rebuilt if missing or corrupt; unavailable SQLite or unwritable storage falls back
to the existing reader. SQLite uses Node's built-in `node:sqlite` (Node 22.13+).

While the app runs, a read-only INBOX IMAP IDLE connection signals mailbox changes. Other folders
are checked every minute; servers without IDLE use the same timed fallback. New-mail checks use
UIDNEXT checkpoints and fetch only missing headers. A count mismatch, UIDVALIDITY change, missing
checkpoint or 30-minute reconciliation deadline triggers a full UID enumeration. Manual mailbox
coverage checks still validate all saved files. Local backups survive server-side deletions.

The watcher releases the backup lock between checks, switches with the active account, and renews
its session every ten minutes so Microsoft OAuth credentials can refresh. Failed sessions are
retried on subsequent dashboard refreshes with a 30-second minimum retry interval. Closing the app
ends monitoring; the next launch catches up. This requires no hosted webhook server. Provider API
webhooks and full flag synchronization are not part of this implementation.

</details>

<details>
<summary><b>Searching mail with filters</b></summary>

<br>

Open Search with <kbd>Ctrl</kbd>+<kbd>K</kbd> and choose **Mails**, then expand **Mail filters**. Combine a
sender name/address, folder, sent-date range and backup status with the search text.
The sender field offers choices from the account's full index and also accepts typed
text. Empty date fields show today's local date as a placeholder without applying a filter.
Filters apply in SQLite before pagination, and changing a filter returns to page one.
Dates include both selected days in your local time; undated messages are excluded
when a date range is active. **Clear filters** removes the mail filters while keeping
your search text. Choosing Mails with an empty query browses all indexed mail.
Search covers subject, sender and folder metadata; message bodies and attachments
are not searched. The fallback reader honors the same filters if SQLite is unavailable.

Run `npm.cmd run test:search:ui` for the search dialog checks (requires Microsoft Edge).
This uses synthetic mail metadata and a temporary SQLite database, without a mailbox.

</details>

## Development

Development happens on `dev`; `main` is reserved for verified releases. The manual
GitHub Actions workflow builds an installer artifact without publishing a release.

```sh
npm.cmd ci
npm.cmd test
npm.cmd run build
npm.cmd run tauri:dev   # run the desktop app
```

See the [Windows guide](docs/WINDOWS.md) for native runtime and installer prerequisites.

## License

Copyright (c) 2026 Ayush Kumar. Bmail is available under the [MIT License](LICENSE).
You may use, modify, and redistribute it, including commercially, provided you
retain the copyright and license notice in copies or substantial portions of the
software. A visible credit in your app's interface is not required.

Third-party components retain their own licenses and notices. Packaged builds
include Bmail's license in `engine/LICENSE`, Node.js notices in
`engine/NODE-LICENSE.txt`, and the production dependencies' distributed license files.
