# Shopee Selling Coach → home-ai (Chrome MV3)

Intercepts **category** / **item** responses from `seller-coach/trending-products` on [banhang.shopee.vn](https://banhang.shopee.vn) and forwards them to the home-ai ingest API.

## Prerequisites (home-ai)

1. Add to `.env` in the `home-ai` project root:

   ```bash
   SELLING_COACH_EXTENSION_SECRET='long-random-string'
   ```

2. Apply the Selling Coach-related Prisma schema to your DB (`npx prisma db push` or migrations).

3. Run the Next.js app (e.g. `http://localhost:3000`).

## Build and load

```bash
cd shopee-selling-coach-ext
npm install
npm run build
```

Chrome → **Extensions** → **Developer mode** → **Load unpacked** → select this folder (`shopee-selling-coach-ext`).

If `dist/` is missing, run `npm run build` first.

## Usage

1. Open **Selling Coach → Trending** in the seller center (`banhang.shopee.vn`).
2. Click the extension icon → expand **Connection** → set **home-ai Base URL** and **Extension secret** (same value as `SELLING_COACH_EXTENSION_SECRET`). Values auto-save on blur (`change` event). The host label under the URL shows which origin the Bearer token will be sent to.
3. **Initialize** — deletes today's plan rows, reloads the tab, and seeds plans from the first category API response. Click **Initialize** twice within 4 seconds to confirm (a native `confirm()` dialog would close the popup).
4. Once plans exist for today, **Item crawl** becomes enabled. It walks each category and clicks keywords in rank order. If it was interrupted, re-running automatically resumes from the next missing rank (read from the DB).
5. **Stop** uses a *flush-then-stop* policy: the current in-memory batch is POSTed to the ingest API, then the loop exits. Already-captured data is never dropped.

Status in the popup calls `GET /api/selling-coach/status` (with `l1CatId` when derivable from the tab URL, otherwise aggregated totals for today).

## How it works

- A MAIN-world script wraps `fetch` / `XMLHttpRequest` and only forwards responses whose URL host is exactly `banhang.shopee.vn` and whose path matches `/seller-coach/trending-products/(category|item)`.
- The content script receives `postMessage` events, verifies the referenced URL origin, and buffers events while crawling. When not crawling, it just caches the latest `l1_cat_id` from event URLs.
- The background service worker posts batches to `POST /api/selling-coach/ingest`. The server returns **201 Created** when at least one row was written and **409 Conflict** when nothing changed (e.g. the same item was re-captured). Both are treated as success by the extension; only 2xx/409 clear the last-error state.

## Security notes

- `host_permissions` is narrowed to `banhang.shopee.vn`, `localhost:3000`, and `127.0.0.1:3000`. Add your production home-ai origin to both `manifest.json` and rebuild before switching.
- Message handlers in the service worker reject any sender whose `sender.id` does not match the extension id, and gate tab-bound handlers (`CAPTURE_BATCH`, `INJECT_MAIN`) on `sender.tab.url` starting with `https://banhang.shopee.vn/`.
- `START_INIT` / `RESET_PLAN` are popup-only and verify the target tab URL before deleting plans.
- The popup validates the Base URL as `http:` or `https:` and displays the target host so typos don't silently exfiltrate the Bearer token.
- The secret lives in `chrome.storage.local` in plaintext (Chrome has no per-extension secret store). Treat that storage like any other local app secret.

## Troubleshooting

| Symptom | Likely cause |
|---------|----------------|
| ingest **401** | Secret mismatch — compare popup and `SELLING_COACH_EXTENSION_SECRET` |
| ingest **500** SERVER_MISCONFIGURED | Missing env vars on the server |
| ingest **409** only | No new data; the server already has the captured items. Safe. |
| **403** / Shopee throttling | Too many requests — increase delays in **Run options** |
| Plan counts empty | Run **Initialize** after reload so the category API fires |
| No data captured | Reload the trending page after changing settings so hooks attach |
| "A crawl is already running" | Click **Stop** first; the current batch will be flushed and the loop will exit |

## Development

- `npm run watch` — rebuild `dist/` on source changes
- Sources: `src/background.ts`, `src/content.ts`, `src/inject-main.ts`, `src/popup.ts`
