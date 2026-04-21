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
2. Click the extension icon → expand **Connection** → set **home-ai Base URL** and **Extension secret** (same value as `SELLING_COACH_EXTENSION_SECRET`). Values persist on focus change / field blur (`change`).
3. **Initialize** → deletes today's plan rows, reloads the tab, waits for the category API, then sends a batch to ingest (HTTP **201** required). Confirm by clicking **Initialize** twice within 4 seconds.
4. When plans exist for today, **Item crawl** is enabled. It walks categories and clicks keywords in rank order; batches are posted to ingest.
5. **Stop** cancels the overlay-driven crawl on the tab.

Status in the popup calls `GET /api/selling-coach/status` (with `l1CatId` when derivable from the tab URL, or aggregated totals otherwise).

## How it works

- A script in the **MAIN** world wraps `fetch` / `XMLHttpRequest` and reads `seller-coach/trending-products` responses.
- The content script receives `postMessage` events and buffers them during crawl modes.
- The background worker sends batches to `POST /api/selling-coach/ingest` and expects **201** on successful writes.

## Production Base URL

Add your real API origin to `manifest.json` `host_permissions` if you narrow `https://*/*`. By default many HTTPS origins are allowed.

## Troubleshooting

| Symptom | Likely cause |
|---------|----------------|
| ingest **401** | Secret mismatch — compare popup and `SELLING_COACH_EXTENSION_SECRET` |
| ingest **500** SERVER_MISCONFIGURED | Missing env vars on the server |
| **403** / Shopee throttling | Too many requests — increase delays in **Run options** |
| Plan counts empty | Run **Initialize** after reload so the category API fires |
| No data captured | Reload the trending page after changing settings so hooks attach |

## Development

- `npm run watch` — rebuild `dist/` on source changes
- Sources: `src/background.ts`, `src/content.ts`, `src/inject-main.ts`, `src/popup.ts`
