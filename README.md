# Queue for ChatGPT

A minimal Firefox extension that lets you queue follow-up messages on **chatgpt.com** and sends them one at a time after each reply finishes.

Plain JavaScript. No dependencies, no tracking, no network requests.

## Install

Install from **Firefox Add-ons**: `https://addons.mozilla.org/en-US/firefox/addon/queue-for-chatgpt/`

## Shortcuts & Controls

| Action | How |
| --- | --- |
| Send or queue | **Enter** — sends when idle, queues while a reply is running or items are waiting |
| Always queue | **Alt+Enter** (even when idle) |
| New line | **Shift+Enter** |
| Send immediately | **Ctrl+Enter** / **Cmd+Enter** (skips the queue, then waits for that reply) |
| Queue by mouse | Click ChatGPT's **Send** button while busy, or use **Add message…** inside the panel |
| Open / fold panel | Click the **Queue** chip above the message box (**▾** to fold) |
| Manage items | **▲ ▼** reorder, **✎** edit, **✕** delete, **Pause / Resume** |

## Behavior & Safety

- Never overwrites text you are typing in the message box.
- Keeps drafts with files or mention pills in place and waits for their turn.
- Auto-pauses if a reply errors, hits a usage limit, fails to appear, or you press Stop.
- Separate queues per conversation, tab, and Firefox container.
- Saved locally in `browser.storage.local` so queues survive reloads.

## Permissions & Privacy

Only asks for `storage` and access to `https://chatgpt.com/*`. No analytics, no ads, no accounts, and nothing ever leaves your browser.

## License

MIT
