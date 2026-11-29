# Ask your email: RAG + MCP server

Bmail includes a [Model Context Protocol](https://modelcontextprotocol.io) (MCP) server. It lets an AI assistant such as Claude Desktop or Claude Code search your **saved** email and answer questions about it, for example:

- "When is the Canara Bank UAT setup due, and who is handling it?"
- "Summarize the DB access discussion with Ravi."
- "What did Union Bank send me about the meeting link last week?"

The assistant decides what to search, reads the most relevant emails and threads, and answers with references to subject, sender and date.

## How it works

1. **Index.** Bmail builds a search index next to each backup (`backups/.cache/rag.<platform>.db`). Each email is split into passages and indexed two ways:
   - **Keywords** with SQLite FTS5 (BM25 ranking, with stemming).
   - **Meaning** with a small local embedding model ([potion-base-8M](https://huggingface.co/minishlab/potion-base-8M), MIT license), so "database permissions" also finds "DB access request".
2. **Rank.** A search combines the keyword score, the meaning score and how well the subject matches, with a slight preference for recent mail. It returns the best passage from each email.
3. **Keep current.** The server checks each backup's `manifest.json` every 20 seconds. When a backup adds or removes mail, only those emails are re-indexed. You never need to rebuild by hand.
4. **Answer.** Your assistant's own model writes the answer. Bmail only supplies the emails.

### Privacy

- Everything runs on your computer. Email content is **never** sent anywhere for indexing.
- The only download is the public search model (about 30 MB, once). It's pinned to an exact version and checked against SHA-256 hashes. The Docker image already contains it.
- The emails you ask about are sent to the assistant's model, as with any question you ask it.
- The server is read-only. It never changes, moves or deletes mail.
- Emails are treated as untrusted data. The assistant is told never to follow instructions that appear inside an email.

## Tools

| Tool | What it does |
| --- | --- |
| `search_emails` | Searches by meaning and keywords. Optional filters: `account`, `folder`, `from`, `after`, `before` (YYYY-MM-DD) and `limit`. |
| `get_email` | Returns the full headers and plain-text body of one email. |
| `get_thread` | Returns every saved message in the same conversation, oldest first. |
| `mailbox_status` | Shows saved mailboxes, how many emails are indexed, when the index last updated, and whether meaning-based search is active. |
| `refresh_index` | Indexes newly saved mail immediately. |

## Setup: Windows desktop app

The server is included in the Bmail runtime from version 0.12.0. It runs when your assistant starts it, and keeps the index current for as long as the assistant is open.

**Claude Desktop:** open *Settings → Developer → Edit Config* and add the following to `claude_desktop_config.json`. Replace `<you>` with your Windows user name.

```json
{
  "mcpServers": {
    "bmail": {
      "command": "C:\\Users\\<you>\\AppData\\Local\\Bmail\\engine\\node.exe",
      "args": ["C:\\Users\\<you>\\AppData\\Local\\Bmail\\engine\\mcp-server.cjs"]
    }
  }
}
```

**Claude Code:**

```cmd
claude mcp add bmail -- "%LOCALAPPDATA%\Bmail\engine\node.exe" "%LOCALAPPDATA%\Bmail\engine\mcp-server.cjs"
```

Restart the assistant. The first start downloads the search model and indexes your mail; with about 1,500 emails this takes under a minute. Later starts only index new mail.

To index ahead of time, run:

```cmd
"%LOCALAPPDATA%\Bmail\engine\node.exe" "%LOCALAPPDATA%\Bmail\engine\mcp-server.cjs" --index-only
```

## Setup: Docker

The Docker web server also serves MCP at `http://localhost:3000/mcp` (Streamable HTTP). It indexes in the background and picks up new mail as the container's backups save it.

Every request needs a bearer token. On first start, Bmail creates one in `mcp-token.txt` in your data folder (`%LOCALAPPDATA%\Bmail\mcp-token.txt` if you mount the desktop folder). To choose your own token instead, set the `BMAIL_MCP_TOKEN` environment variable.

**Claude Code:**

```cmd
claude mcp add --transport http bmail http://localhost:3000/mcp --header "Authorization: Bearer <token>"
```

Other MCP clients that support Streamable HTTP use the same URL and header.

> [!WARNING]
> Anyone with the token can read your saved mail. Keep port 3000 on your own machine or private network. Don't expose it to the internet without HTTPS in front of it.

## Settings

| Variable | Default | Purpose |
| --- | --- | --- |
| `BMAIL_MCP` | on | Set to `off` to disable the MCP endpoint in the Docker server. |
| `BMAIL_MCP_TOKEN` | generated | The bearer token for `/mcp`. |
| `BMAIL_RAG_POLL_MS` | `20000` | How often to check backups for new mail, in milliseconds. |
| `BMAIL_MODEL_DIR` | `<data>/models/potion-base-8M` | Where the search model is stored. |
| `BMAIL_DATA_DIR` | detected | The Bmail data folder (the one that contains `accounts`). |

## Troubleshooting

- **`mailbox_status` shows `semanticSearch: false`.** The model couldn't be downloaded, for example because you're offline. Keyword search still works. Meaning-based search turns on automatically after the next successful start.
- **A new email isn't found yet.** Wait about 20 seconds after the backup finishes, or ask the assistant to run `refresh_index`.
- **Starting over.** Delete `backups\.cache\rag.*.db`. The index is a disposable cache that gets rebuilt from your saved `.eml` files.
- **Docker and desktop running together.** Each keeps its own index file (`rag.linux.db` or `rag.win32.db`), so they never interfere with each other.
