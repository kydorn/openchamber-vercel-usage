# Vercel AI Gateway Usage for OpenChamber

Shows your Vercel AI Gateway usage in OpenChamber as a usage provider next to the built-in ones: Token Pass 5-hour and monthly windows as percentages, or your AI Gateway credits balance when there is no Token Pass. OpenChamber draws the card itself on **Settings → Usage**, where the provider is listed as **Vercel AI Gateway**. It can also show it in the header, Work Status, the phone and the desktop tray.

## Requirements

- OpenChamber **2.6.0 or newer**.
- A Vercel **AI Gateway** key for the team that owns Token Pass, stored for the `vercel` (or `vercel-token-pass`) provider in OpenCode.
- Use a **standard** AI Gateway API key. Vercel refuses Token Pass-scoped keys on `/v1/credits` with `403`.

## Install

1. Open OpenChamber → **Settings → Extensions**.
2. Paste the repository URL and choose **Add**:

   ```text
   https://github.com/kydorn/openchamber-vercel-usage
   ```

   For a desktop deep link, use `openchamber://extensions/install?url=https%3A%2F%2Fgithub.com%2Fkydorn%2Fopenchamber-vercel-usage` where links to the app are supported.
3. Approve the local service. The dialog lists the providers whose credential the extension receives: `vercel` and `vercel-token-pass`.
4. Open **Settings → Usage** and pick **Vercel AI Gateway**. Tick **Show in Work Status** if you want it in the header too.

There is no panel to open and nothing to build: the extension is a service-only usage provider and ships ready to run. Git installs update through **Settings → Extensions** when `version` changes; add `#v1.0.0` to the URL to pin this release.

## What it reads

`GET https://ai-gateway.vercel.sh/v1/credits` with the key OpenCode holds, reading `token_pass` and, when there is no pass, `balance`:

| OpenChamber row | Source | Notes |
| --- | --- | --- |
| 5-hour limit | `token_pass.window.used` / `limit` | Shown as a percentage, not dollars. Shown only when Vercel reports a window; Token Pass Plus has none. |
| Monthly | `token_pass.granted` minus `token_pass.remaining`, divided by `granted` | Shown as a percentage of the monthly allowance, reset at `token_pass.resets_at`. If `granted` is absent, the row shows the remaining dollar amount without a percentage. |
| Credits balance | `balance` | Shown only when the team has no active Token Pass and `balance > 0`. It is a balance row with no bar or percentage, because AI Gateway credits have no limit. |

The Token Pass dollar amounts are Vercel's credit-accounting units, not the list-price usage allowance, so they are not shown as quota values. AI Gateway credits (`balance`, `total_used`) are separate money and are ignored while Token Pass is active.

The key stays in the local service. It calls only `https://ai-gateway.vercel.sh`, listens on `127.0.0.1` only, and stores nothing.

## Development

```sh
bun install
bun test        # mapping, HTTP service, host schema and manifest checks
bun run check   # OpenChamber's guest checker
```

`service/main.js` is the shipped entry. `VERCEL_AI_GATEWAY_URL` overrides the API base for local testing.
