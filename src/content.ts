const MSG_TYPE = "SHOPEE_SELLING_COACH_CAPTURE";
const EXT_SOURCE = "shopee-selling-coach-ext";
const SHOPEE_ORIGIN = "https://banhang.shopee.vn";
const STORAGE_RUNNING = "sellingCoachCrawlRunning";
export {};

type CrawlMode = "init" | "item" | null;

type CapturedEvent = {
  kind: "category" | "item";
  url: string;
  body: unknown;
  capturedAt: string;
  keywordRank?: number | null;
  planOnlyCreate?: boolean;
};

/** Events buffered while crawling; flushed with sendBatch(). */
const capturedEvents: CapturedEvent[] = [];

let crawlCancelled = false;
let crawlMode: CrawlMode = null;
/** Latest intentionally clicked keyword rank (1-based); maps item events. */
let lastClickedKeywordRank: number | null = null;
/** Latest l1_cat_id parsed from any seller-coach XHR URL, crawl or not. */
let lastSeenL1CatId: number | null = null;

function isCrawling(): boolean {
  return crawlMode !== null;
}

function enqueueEvent(evt: CapturedEvent) {
  capturedEvents.push(evt);
}

/** Drain capturedEvents and POST via background CAPTURE_BATCH; returns whether ingest returned 201. */
async function sendBatch(): Promise<boolean> {
  if (capturedEvents.length === 0) return true;
  const batch = capturedEvents.splice(0);
  // Force category rows before items so items can attach to plans.
  batch.sort((a, b) => {
    if (a.kind === b.kind) return 0;
    return a.kind === "category" ? -1 : 1;
  });
  try {
    const res = await chrome.runtime.sendMessage({
      type: "CAPTURE_BATCH",
      events: batch,
    });
    return Boolean(res?.ok);
  } catch {
    return false;
  }
}

const CRAWL_OVERLAY_ID = "shopee-selling-coach-crawl-overlay";
const OV_TITLE_ID = "shopee-selling-coach-ov-title";
const OV_DESC_ID = "shopee-selling-coach-ov-desc";

function hideCrawlOverlay() {
  document.getElementById(CRAWL_OVERLAY_ID)?.remove();
  document.body.style.overflow = "";
}

function setCrawlOverlayText(title: string, descHtml: string) {
  const t = document.getElementById(OV_TITLE_ID);
  const d = document.getElementById(OV_DESC_ID);
  if (t) t.textContent = title;
  if (d) d.innerHTML = descHtml;
}

function showCrawlOverlay(title: string, descHtml: string) {
  hideCrawlOverlay();
  document.body.style.overflow = "hidden";
  const wrap = document.createElement("div");
  wrap.id = CRAWL_OVERLAY_ID;
  wrap.setAttribute("data-shopee-ext", "crawl-overlay");
  wrap.style.cssText =
    "position:fixed;inset:0;z-index:2147483646;background:rgba(0,0,0,0.5);display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box;";
  const card = document.createElement("div");
  card.style.cssText =
    "background:#fff;border-radius:12px;padding:20px 24px;max-width:360px;font:14px/1.5 system-ui,sans-serif;box-shadow:0 8px 32px rgba(0,0,0,0.35);";
  const titleEl = document.createElement("p");
  titleEl.id = OV_TITLE_ID;
  titleEl.style.cssText = "margin:0 0 10px;font-weight:600;font-size:15px;";
  titleEl.textContent = title;
  const descEl = document.createElement("p");
  descEl.id = OV_DESC_ID;
  descEl.style.cssText = "margin:0 0 14px;color:#333;font-size:13px;";
  descEl.innerHTML = descHtml;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.textContent = "Stop";
  btn.style.cssText =
    "padding:8px 16px;border-radius:8px;border:1px solid #c5221f;background:#ea4335;color:#fff;cursor:pointer;font-size:13px;font-weight:500;";
  btn.addEventListener("click", () => {
    // Flush-then-stop: let the running loop finish its finally block so
    // already-captured items get persisted before the overlay disappears.
    if (crawlMode !== null) {
      crawlCancelled = true;
      setCrawlOverlayText(
        "Stopping",
        "Flushing the last batch before stopping…"
      );
    } else {
      hideCrawlOverlay();
    }
  });
  card.appendChild(titleEl);
  card.appendChild(descEl);
  card.appendChild(btn);
  wrap.appendChild(card);
  document.documentElement.appendChild(wrap);
}

chrome.runtime.sendMessage({ type: "INJECT_MAIN" }).catch(() => {});

window.addEventListener("message", (ev: MessageEvent) => {
  if (ev.source !== window) return;
  const d = ev.data;
  if (!d || d.type !== MSG_TYPE || d.source !== EXT_SOURCE) return;

  // Page scripts share the same window and can forge messages matching the
  // type/source literal. Extra defence: the referenced URL must be on the
  // Shopee origin, otherwise a forged payload could point to arbitrary data.
  if (typeof d.url !== "string") return;
  let eventOrigin: string | null = null;
  try {
    eventOrigin = new URL(d.url, location.href).origin;
  } catch {
    return;
  }
  if (eventOrigin !== SHOPEE_ORIGIN) return;

  // Always observe URLs to cache l1_cat_id so re-clicking an already-selected category still works.
  const l1 = parseL1CatIdFromUrlString(d.url);
  if (l1 != null) lastSeenL1CatId = l1;

  if (!isCrawling()) return; // Only buffer payloads while crawling.

  if (d.kind === "category") {
    enqueueEvent({
      kind: "category",
      url: d.url,
      body: d.body,
      capturedAt: d.capturedAt,
      // During item crawl, category re-fires must not overwrite plan metadata.
      planOnlyCreate: crawlMode === "item",
    });
    return;
  }

  if (d.kind === "item") {
    enqueueEvent({
      kind: "item",
      url: d.url,
      body: d.body,
      capturedAt: d.capturedAt,
      keywordRank: lastClickedKeywordRank,
    });
  }
});

function sleep(ms: number) {
  return new Promise<void>((r) => setTimeout(r, ms));
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function isRoughlyDisplayed(el: HTMLElement): boolean {
  const st = window.getComputedStyle(el);
  if (st.display === "none" || st.visibility === "hidden") return false;
  if (el.getAttribute("aria-hidden") === "true") return false;
  return true;
}

function findCategorySelectTrigger(): HTMLElement | null {
  const list = document.querySelector(".trending-searches__list");
  if (!list) return null;
  let el: Element | null = list;
  for (let depth = 0; depth < 28 && el; depth++) {
    const s = el.querySelector(".eds-select");
    if (s) return s as HTMLElement;
    el = el.parentElement;
  }
  return null;
}

function queryCategoryOptions(selectRoot: HTMLElement | null): HTMLElement[] {
  const panels = document.querySelectorAll<HTMLElement>(".eds-select__options");
  type Candidate = { panel: HTMLElement; options: HTMLElement[] };
  const candidates: Candidate[] = [];

  for (const panel of panels) {
    if (!isRoughlyDisplayed(panel)) continue;
    const opts = Array.from(
      panel.querySelectorAll<HTMLElement>(".eds-option")
    ).filter((o) => o.getAttribute("aria-disabled") !== "true");
    if (opts.length === 0) continue;
    candidates.push({ panel, options: opts });
  }

  if (candidates.length === 0) return [];

  if (selectRoot) {
    for (const c of candidates) {
      if (selectRoot.contains(c.panel)) return c.options;
    }
    let n: Element | null = selectRoot.nextElementSibling;
    for (let i = 0; i < 8 && n; i++) {
      if (n instanceof HTMLElement && n.classList.contains("eds-select__options")) {
        const hit = candidates.find((x) => x.panel === n);
        if (hit) return hit.options;
      }
      const nested = n.querySelector?.(".eds-select__options");
      if (nested instanceof HTMLElement) {
        const hit = candidates.find((x) => x.panel === nested);
        if (hit) return hit.options;
      }
      n = n.nextElementSibling;
    }
  }

  candidates.sort((a, b) => b.options.length - a.options.length);
  return candidates[0].options;
}

async function waitForCategoryOptions(
  selectRoot: HTMLElement | null,
  maxWaitMs = 5000,
  stepMs = 120
): Promise<HTMLElement[]> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    const opts = queryCategoryOptions(selectRoot);
    if (opts.length > 0) return opts;
    await sleep(stepMs);
  }
  return queryCategoryOptions(selectRoot);
}

const L1_CAT_KEYS = [
  "l1_cat_id",
  "l1CatId",
  "l1_catId",
  "l1_category_id",
] as const;

function parseL1CatIdFromUrlString(urlStr: string): number | null {
  try {
    const u = new URL(urlStr, location.href);
    for (const k of L1_CAT_KEYS) {
      const v = u.searchParams.get(k);
      if (v) {
        const n = Number.parseInt(v, 10);
        if (Number.isFinite(n)) return n;
      }
    }
  } catch {
    /* ignore */
  }
  return null;
}

function parseL1CatIdFromLocation(): number | null {
  return parseL1CatIdFromUrlString(location.href);
}

/**
 * Shopee SPA often omits l1_cat_id from the page URL; recent /category and /item XHR URLs include it.
 * Priority: (1) newest buffered event URL, (2) global cache lastSeenL1CatId, (3) location.
 */
function parseL1CatIdFromRecentEvents(): number | null {
  for (let i = capturedEvents.length - 1; i >= 0; i--) {
    const l1 = parseL1CatIdFromUrlString(capturedEvents[i].url);
    if (l1 != null) return l1;
  }
  if (lastSeenL1CatId != null) return lastSeenL1CatId;
  return parseL1CatIdFromLocation();
}

/**
 * Wait up to maxWaitMs for l1_cat_id after a category click.
 * Re-clicking the current category may not fire a new XHR; global cache covers that.
 */
async function waitForCurrentL1CatId(
  maxWaitMs = 4000,
  stepMs = 150
): Promise<number | null> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    const l1 = parseL1CatIdFromRecentEvents();
    if (l1 != null) return l1;
    await sleep(stepMs);
  }
  return parseL1CatIdFromRecentEvents();
}

type KeywordProgress = {
  plannedCount: number;
  capturedCount: number;
  nextMissingRank: number | null;
  isComplete: boolean;
};

async function fetchProgress(
  baseUrl: string,
  secret: string,
  l1CatId: number
): Promise<KeywordProgress | null> {
  const root = baseUrl.replace(/\/$/, "");
  try {
    const res = await fetch(
      `${root}/api/selling-coach/status?l1CatId=${encodeURIComponent(String(l1CatId))}`,
      { headers: { Authorization: `Bearer ${secret}` } }
    );
    if (!res.ok) return null;
    const j = (await res.json()) as {
      plannedCount?: number;
      capturedCount?: number;
      nextMissingRank?: number | null;
      isComplete?: boolean;
    };
    return {
      plannedCount: typeof j.plannedCount === "number" ? j.plannedCount : 0,
      capturedCount: typeof j.capturedCount === "number" ? j.capturedCount : 0,
      nextMissingRank:
        typeof j.nextMissingRank === "number" && Number.isFinite(j.nextMissingRank)
          ? j.nextMissingRank
          : null,
      isComplete: Boolean(j.isComplete),
    };
  } catch {
    return null;
  }
}

async function waitForPlanned(
  baseUrl: string,
  secret: string,
  l1CatId: number,
  timeoutMs = 7000,
  stepMs = 250
): Promise<KeywordProgress | null> {
  const deadline = Date.now() + timeoutMs;
  let last: KeywordProgress | null = null;
  while (Date.now() < deadline) {
    last = await fetchProgress(baseUrl, secret, l1CatId);
    if (last && last.plannedCount > 0) return last;
    await sleep(stepMs);
  }
  return last;
}

async function loadConfig(): Promise<{ baseUrl: string; secret: string } | null> {
  const s = await chrome.storage.local.get(["homeAiBaseUrl", "extensionSecret"]);
  const baseUrl = String(s.homeAiBaseUrl ?? "").trim().replace(/\/$/, "");
  const secret = String(s.extensionSecret ?? "");
  if (!baseUrl || !secret) return null;
  return { baseUrl, secret };
}

/* =================================================================================
 * Phase 1: Initialize — batch first /category + auto-fired /item after reload
 * ================================================================================= */

async function runInit() {
  crawlCancelled = false;
  crawlMode = "init";
  capturedEvents.length = 0;
  lastClickedKeywordRank = 1; // First keyword after reload is rank 1

  showCrawlOverlay(
    "Initializing",
    "Collecting the Shopee category response to build today's plan rows.<br/>Please wait."
  );
  await chrome.storage.local.set({
    sellingCoachLastError: "",
    [STORAGE_RUNNING]: true,
  });

  try {
    const cfg = await loadConfig();
    if (!cfg) {
      await chrome.storage.local.set({
        sellingCoachLastError:
          "Configure home-ai Base URL and secret in the extension popup.",
      });
      setCrawlOverlayText("Initialize failed", "Set home-ai URL and secret in the popup first.");
      await sleep(1500);
      return;
    }

    // Wait up to 10s for category; then ~2s more for possible auto-fired item.
    const deadline = Date.now() + 10000;
    let sawCategory = false;
    while (!crawlCancelled && Date.now() < deadline) {
      if (capturedEvents.some((e) => e.kind === "category")) {
        sawCategory = true;
        break;
      }
      await sleep(200);
    }

    if (!sawCategory) {
      await chrome.storage.local.set({
        sellingCoachLastError:
          "No category API response after reload. Try again from the trending page.",
      });
      setCrawlOverlayText("Initialize failed", "No category API response.");
      await sleep(1500);
      return;
    }

    // Auto-fired item may be delayed; wait a bit longer
    const drainDeadline = Date.now() + 2000;
    while (!crawlCancelled && Date.now() < drainDeadline) {
      await sleep(200);
    }

    if (crawlCancelled) return;

    // Resolve l1_cat_id from API event URLs before flush (SPA may omit it from location).
    const l1 = parseL1CatIdFromRecentEvents();

    const ok = await sendBatch();
    if (!ok) {
      await chrome.storage.local.set({
        sellingCoachLastError:
          "Did not receive ingest 201. Check server and network.",
      });
      setCrawlOverlayText("Initialize failed", "Ingest failed.");
      await sleep(1500);
      return;
    }

    if (l1 != null) {
      const p = await waitForPlanned(cfg.baseUrl, cfg.secret, l1);
      if (p && p.plannedCount > 0) {
        setCrawlOverlayText(
          "Initialize complete",
          `Today's plans ${p.plannedCount} · already captured ${p.capturedCount}.<br/>Run <strong>Item crawl</strong> next.`
        );
        await sleep(1200);
        return;
      }
    }

    // If l1_cat_id is missing, still show today's aggregate from status.
    try {
      const res = await fetch(`${cfg.baseUrl}/api/selling-coach/status`, {
        headers: { Authorization: `Bearer ${cfg.secret}` },
      });
      if (res.ok) {
        const j = (await res.json()) as {
          plannedCount?: number;
          capturedCount?: number;
          categoryCount?: number | null;
        };
        const planned = Number(j.plannedCount ?? 0);
        const captured = Number(j.capturedCount ?? 0);
        const cats = Number(j.categoryCount ?? 0);
        setCrawlOverlayText(
          "Initialize complete",
          `Today's plans total ${planned} (${cats} categories) · captured ${captured}.<br/>Run <strong>Item crawl</strong> next.`
        );
        await sleep(1200);
        return;
      }
    } catch {
      /* ignore */
    }
    setCrawlOverlayText(
      "Initialize complete",
      "Plans were created. Run <strong>Item crawl</strong> next."
    );
    await sleep(1000);
  } finally {
    // Flush-then-stop: any category/item events still buffered (e.g. because
    // the user cancelled during the drain window) should be persisted before
    // we let go. Best-effort; errors are tolerated.
    if (capturedEvents.length > 0) {
      try {
        await sendBatch();
      } catch {
        /* ignore */
      }
    }
    crawlMode = null;
    await chrome.storage.local.set({ [STORAGE_RUNNING]: false });
    hideCrawlOverlay();
  }
}

/* =================================================================================
 * Phase 2: Item crawl — category dropdown × keyword clicks by rank vs DB plan
 * ================================================================================= */

async function selectCategoryByIndex(
  ci: number,
  categoryDelayMs: number
): Promise<string | null> {
  const t = findCategorySelectTrigger();
  if (!t) return null;
  t.click();
  await sleep(300);
  const opts = await waitForCategoryOptions(t, 4000, 100);
  if (!opts[ci]) return null;
  const label = opts[ci].textContent?.trim().slice(0, 48) || String(ci + 1);
  opts[ci].click();
  await sleep(Math.max(600, categoryDelayMs));
  return label;
}

const KEYWORD_BATCH_SIZE = 5;

async function runItemCrawl(categoryDelayMs: number, keywordDelayMs: number) {
  crawlCancelled = false;
  crawlMode = "item";
  capturedEvents.length = 0;
  // Reset per-run state. lastSeenL1CatId is kept (it's a cache that only helps).
  lastClickedKeywordRank = null;
  // Clear a stale error left by prior runs so the popup status reflects this run.
  await chrome.storage.local.set({
    sellingCoachLastError: "",
    [STORAGE_RUNNING]: true,
  });

  const abortWith = async (errMsg: string) => {
    await chrome.storage.local.set({
      sellingCoachLastError: errMsg,
      [STORAGE_RUNNING]: false,
    });
    crawlMode = null;
  };

  const cfg = await loadConfig();
  if (!cfg) {
    await abortWith(
      "Configure home-ai Base URL and secret in the extension popup."
    );
    return;
  }

  // Preflight: if URL has l1_cat_id, check that category's plans; else today's aggregate.
  const l1Initial = parseL1CatIdFromLocation();
  try {
    const qs = l1Initial != null ? `?l1CatId=${l1Initial}` : "";
    const res = await fetch(`${cfg.baseUrl}/api/selling-coach/status${qs}`, {
      headers: { Authorization: `Bearer ${cfg.secret}` },
    });
    if (!res.ok) {
      await abortWith(`status API ${res.status} — stopping item crawl.`);
      return;
    }
    const j = (await res.json()) as { plannedCount?: number };
    const planned = Number(j.plannedCount ?? 0);
    if (planned === 0) {
      await abortWith("No plans for today. Run Initialize first.");
      return;
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await abortWith(`status request failed: ${msg}`);
    return;
  }

  const trigger = findCategorySelectTrigger();
  if (!trigger) {
    await abortWith(
      "Could not find the category dropdown (.eds-select). Open the trending page and retry."
    );
    return;
  }

  trigger.click();
  const options = await waitForCategoryOptions(trigger, 6000, 120);
  if (options.length === 0) {
    trigger.click();
    await abortWith(
      "Could not find category options (.eds-select__options > .eds-option)."
    );
    return;
  }
  const nCat = options.length;
  trigger.click(); // close panel
  await sleep(250);

  await chrome.storage.local.set({ sellingCoachLastError: "" });
  showCrawlOverlay(
    "Item crawl",
    `Walking <strong>${nCat}</strong> categories and capturing items per keyword.<br/>Keep this tab open.`
  );

  try {
    for (let ci = 0; ci < nCat; ci++) {
      if (crawlCancelled) break;

      const label = await selectCategoryByIndex(ci, categoryDelayMs);
      if (!label) {
        await chrome.storage.local.set({
          sellingCoachLastError: `Failed to select or load category index ${ci}.`,
        });
        break;
      }

      // After switching category, read l1_cat_id from /category or auto-fired /item.
      lastClickedKeywordRank = null;
      const l1 = await waitForCurrentL1CatId();
      if (l1 == null) {
        await chrome.storage.local.set({
          sellingCoachLastError: `Could not resolve l1_cat_id for category ${ci + 1} from API/URL. Try increasing the category delay (ms).`,
        });
        break;
      }

      // Flush re-fired category / auto item after we know l1_cat_id.
      const flushOk = await sendBatch();
      if (!flushOk) {
        await chrome.storage.local.set({
          sellingCoachLastError:
            "Ingest did not return 201 — stopping item crawl.",
        });
        break;
      }

      const progress = await fetchProgress(cfg.baseUrl, cfg.secret, l1);
      if (!progress || progress.plannedCount === 0) {
        setCrawlOverlayText(
          "Item crawl",
          `Category <strong>${ci + 1} / ${nCat}</strong> — no plan rows, skip`
        );
        await sleep(400);
        continue;
      }
      if (progress.isComplete) {
        setCrawlOverlayText(
          "Item crawl",
          `Category <strong>${ci + 1} / ${nCat}</strong> — already complete (${progress.capturedCount}/${progress.plannedCount})`
        );
        await sleep(400);
        continue;
      }

      const root = document.querySelector(".trending-searches__list");
      if (!root) {
        await chrome.storage.local.set({
          sellingCoachLastError:
            "Could not find keyword list (.trending-searches__list).",
        });
        break;
      }
      const allKw = Array.from(
        root.querySelectorAll<HTMLElement>(".trending-searches__list-item")
      );
      const startRank = progress.nextMissingRank ?? 1;
      const startIdx = Math.max(0, startRank - 1);

      setCrawlOverlayText(
        "Item crawl",
        `Category <strong>${ci + 1} / ${nCat}</strong> · ${escapeHtml(label)}<br/>` +
          `Clicking ranks ${startRank}–${progress.plannedCount}…`
      );

      for (let i = startIdx; i < allKw.length && i < progress.plannedCount; i++) {
        if (crawlCancelled) break;
        const rank = i + 1;
        lastClickedKeywordRank = rank;
        allKw[i].click();
        await sleep(keywordDelayMs);

        const chunkEnd =
          (i - startIdx + 1) % KEYWORD_BATCH_SIZE === 0 ||
          i === allKw.length - 1 ||
          i === progress.plannedCount - 1;
        if (chunkEnd && !crawlCancelled) {
          const ok = await sendBatch();
          if (!ok) {
            crawlCancelled = true;
            await chrome.storage.local.set({
              sellingCoachLastError:
                "Ingest did not return 201 — item crawl stopped.",
            });
            break;
          }
        }
      }

      lastClickedKeywordRank = null;
      if (crawlCancelled) break;
    }
  } finally {
    // Flush-then-stop: if the user cancelled mid-keyword-chunk, persist any
    // events we already have before clearing state.
    if (capturedEvents.length > 0) {
      try {
        await sendBatch();
      } catch {
        /* ignore */
      }
    }
    crawlMode = null;
    await chrome.storage.local.set({ [STORAGE_RUNNING]: false });
    hideCrawlOverlay();
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Runtime messages that should only originate from our popup or our own
  // content script. Page scripts cannot send these, but we still gate on the
  // extension id for defence-in-depth.
  if (sender.id !== chrome.runtime.id) {
    sendResponse({ ok: false, reason: "forbidden_sender" });
    return false;
  }

  if (msg?.type === "CRAWL_STOP") {
    const wasRunning = crawlMode !== null;
    if (wasRunning) {
      // Do NOT drop capturedEvents or null crawlMode here. The running flow
      // will flush them in its finally block (flush-then-stop policy).
      crawlCancelled = true;
      setCrawlOverlayText(
        "Stopping",
        "Flushing the last batch before stopping…"
      );
    } else {
      hideCrawlOverlay();
    }
    sendResponse({ ok: true, wasRunning });
    return false;
  }

  if (msg?.type === "INIT") {
    if (crawlMode !== null) {
      sendResponse({ ok: false, reason: "already_running", mode: crawlMode });
      return false;
    }
    void runInit();
    sendResponse({ ok: true, mode: "init" });
    return false;
  }

  if (msg?.type === "ITEM_CRAWL") {
    if (crawlMode !== null) {
      sendResponse({ ok: false, reason: "already_running", mode: crawlMode });
      return false;
    }
    const categoryDelayMs = Math.max(600, Number(msg.categoryDelayMs) || 1500);
    const keywordDelayMs = Math.max(500, Number(msg.keywordDelayMs) || 1500);
    void runItemCrawl(categoryDelayMs, keywordDelayMs);
    sendResponse({ ok: true, mode: "item" });
    return false;
  }

  return false;
});
