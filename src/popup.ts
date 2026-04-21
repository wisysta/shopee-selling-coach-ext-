const $ = (id: string) => document.getElementById(id)!;

function parseL1CatIdFromUrl(url: string | undefined): number | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    const keys = ["l1_cat_id", "l1CatId", "l1_catId", "l1_category_id"] as const;
    for (const k of keys) {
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

async function loadFields() {
  const s = await chrome.storage.local.get([
    "homeAiBaseUrl",
    "extensionSecret",
    "keywordCrawlDelayMs",
    "categoryCrawlDelayMs",
  ]);
  const baseUrl = (s.homeAiBaseUrl as string) || "http://localhost:3000";
  const secret = (s.extensionSecret as string) || "";
  ($("baseUrl") as HTMLInputElement).value = baseUrl;
  ($("secret") as HTMLInputElement).value = secret;
  const d = Number(s.keywordCrawlDelayMs);
  ($("keywordDelay") as HTMLInputElement).value = String(
    Number.isFinite(d) && d >= 500 ? d : 1500
  );
  const cd = Number(s.categoryCrawlDelayMs);
  ($("categoryDelay") as HTMLInputElement).value = String(
    Number.isFinite(cd) && cd >= 600 ? cd : 1500
  );
  // Open Connection when secret is empty so the user can fill it in immediately.
  if (!secret) {
    ($("connDetails") as HTMLDetailsElement).open = true;
  }
}

function fmtTime(iso: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

async function refreshStatusBox() {
  const box = $("statusBox");
  const s = await chrome.storage.local.get([
    "homeAiBaseUrl",
    "extensionSecret",
    "sellingCoachLastError",
    "sellingCoachLastPostAt",
    "sellingCoachLastPostInserted",
  ]);
  const baseUrl = (s.homeAiBaseUrl as string | undefined)?.replace(/\/$/, "");
  const secret = s.extensionSecret as string | undefined;
  const lastErr = (s.sellingCoachLastError as string) || "";
  const lastPostAt = (s.sellingCoachLastPostAt as string) || "";
  const lastPostIn = Number(s.sellingCoachLastPostInserted ?? 0);

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const tabUrl = tab?.url;
  const l1 = parseL1CatIdFromUrl(tabUrl);

  const lines: string[] = [];
  if (tabUrl?.includes("banhang.shopee.vn")) {
    lines.push("Tab: banhang.shopee.vn");
  } else {
    lines.push("Tab: not the Shopee seller page");
  }

  if (lastPostAt) {
    lines.push(`Last ingest OK: ${fmtTime(lastPostAt)} (+${lastPostIn} rows)`);
  }
  if (lastErr) lines.push(`Last error: ${lastErr}`);

  let plannedCount = 0;
  if (baseUrl && secret) {
    try {
      // With l1CatId: per-category detail; without: today's aggregate.
      const qs = l1 != null ? `?l1CatId=${encodeURIComponent(String(l1))}` : "";
      const res = await fetch(`${baseUrl}/api/selling-coach/status${qs}`, {
        headers: { Authorization: `Bearer ${secret}` },
      });
      const text = await res.text();
      if (!res.ok) {
        lines.push(`status API ${res.status}: ${text.slice(0, 120)}`);
      } else {
        const j = JSON.parse(text) as {
          plannedCount?: number;
          capturedCount?: number;
          nextMissingRank?: number | null;
          isComplete?: boolean;
          categoryCount?: number | null;
        };
        plannedCount = Number(j.plannedCount ?? 0);
        const captured = Number(j.capturedCount ?? 0);
        if (l1 != null) {
          const next = j.nextMissingRank ?? "—";
          lines.push(
            `Today's plans ${plannedCount} · captured ${captured} · next rank ${next}` +
              (j.isComplete ? " (complete)" : "")
          );
        } else {
          const cats = j.categoryCount ?? 0;
          lines.push(
            `Today's plans total ${plannedCount} (${cats} categories) · captured ${captured}` +
              (j.isComplete ? " (complete)" : "")
          );
        }
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      lines.push(`status request failed: ${msg}`);
    }
  } else {
    lines.push("Enter home-ai URL and secret (expand Connection).");
  }

  // Item crawl: enabled when there is at least one plan row for today.
  const itemBtn = $("itemCrawl") as HTMLButtonElement;
  const canItem =
    plannedCount > 0 && Boolean(tabUrl?.includes("banhang.shopee.vn"));
  itemBtn.disabled = !canItem;
  itemBtn.title = canItem
    ? "Crawl items according to today's plan rows."
    : "Run Initialize first to create today's plan rows.";

  box.textContent = lines.join("\n");
}

let saveFlashTimer: number | null = null;
function flashSaved() {
  const el = $("saveFlash");
  el.classList.add("visible");
  if (saveFlashTimer != null) window.clearTimeout(saveFlashTimer);
  saveFlashTimer = window.setTimeout(() => el.classList.remove("visible"), 900);
}

async function persistFields() {
  const baseUrl = ($("baseUrl") as HTMLInputElement).value
    .trim()
    .replace(/\/$/, "");
  const secret = ($("secret") as HTMLInputElement).value;
  const keywordCrawlDelayMs = Math.max(
    500,
    Number(($("keywordDelay") as HTMLInputElement).value) || 1500
  );
  const categoryCrawlDelayMs = Math.max(
    600,
    Number(($("categoryDelay") as HTMLInputElement).value) || 1500
  );
  await chrome.storage.local.set({
    homeAiBaseUrl: baseUrl,
    extensionSecret: secret,
    keywordCrawlDelayMs,
    categoryCrawlDelayMs,
  });
  flashSaved();
  await refreshStatusBox();
}

/** Double-click confirm (native confirm steals popup focus and can close it). */
let initConfirmPending = false;
let initConfirmTimer: number | null = null;

function resetInitConfirm() {
  initConfirmPending = false;
  if (initConfirmTimer != null) {
    window.clearTimeout(initConfirmTimer);
    initConfirmTimer = null;
  }
  const btn = $("initBtn") as HTMLButtonElement;
  btn.textContent = "Initialize";
  btn.classList.add("primary");
  btn.classList.remove("danger");
}

async function startInit() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !tab.url?.includes("banhang.shopee.vn")) {
    $("statusBox").textContent =
      "Open the Shopee seller trending tab (banhang.shopee.vn) first.";
    return;
  }

  const initBtn = $("initBtn") as HTMLButtonElement;
  if (!initConfirmPending) {
    initConfirmPending = true;
    initBtn.textContent = "Click again to confirm";
    initBtn.classList.remove("primary");
    initBtn.classList.add("danger");
    $("statusBox").textContent =
      "Click Initialize again within 4 seconds to delete today's plans and reload the tab.";
    initConfirmTimer = window.setTimeout(resetInitConfirm, 4000);
    return;
  }

  resetInitConfirm();
  const itemBtn = $("itemCrawl") as HTMLButtonElement;
  initBtn.disabled = true;
  itemBtn.disabled = true;
  $("statusBox").textContent =
    "Initializing… reloading the tab and waiting for the category API.\n" +
    "(You can close the popup—the background worker will finish. Reopen to see status.)";

  try {
    const res = await chrome.runtime.sendMessage({
      type: "START_INIT",
      tabId: tab.id,
    });
    if (!res?.ok) {
      $("statusBox").textContent =
        `Initialize failed: ${res?.reason ?? "unknown"}. See the status box above.`;
    } else {
      $("statusBox").textContent = `Initialize done (deleted ${res.deleted ?? 0} rows). Refreshing status…`;
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    $("statusBox").textContent = `Initialize failed: ${msg}`;
  } finally {
    initBtn.disabled = false;
    await refreshStatusBox();
  }
}

async function startItemCrawl() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !tab.url?.includes("banhang.shopee.vn")) {
    $("statusBox").textContent =
      "Open the Shopee seller trending tab (banhang.shopee.vn) first.";
    return;
  }
  const categoryDelayMs = Math.max(
    600,
    Number(($("categoryDelay") as HTMLInputElement).value) || 1500
  );
  const keywordDelayMs = Math.max(
    500,
    Number(($("keywordDelay") as HTMLInputElement).value) || 1500
  );
  try {
    await chrome.tabs.sendMessage(tab.id, {
      type: "ITEM_CRAWL",
      categoryDelayMs,
      keywordDelayMs,
    });
    $("statusBox").textContent = "Item crawl started. Check the Shopee tab.";
  } catch {
    $("statusBox").textContent =
      "Could not reach the content script. Reload the page and try again.";
  }
}

async function stopCrawl() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return;
  try {
    await chrome.tabs.sendMessage(tab.id, { type: "CRAWL_STOP" });
  } catch {
    /* ignore */
  }
}

void loadFields().then(() => refreshStatusBox());

chrome.storage.onChanged.addListener(() => {
  void refreshStatusBox();
});

for (const id of ["baseUrl", "secret", "keywordDelay", "categoryDelay"]) {
  $(id).addEventListener("change", () => void persistFields());
}
$("initBtn").addEventListener("click", () => void startInit());
$("itemCrawl").addEventListener("click", () => void startItemCrawl());
$("stopBtn").addEventListener("click", () => void stopCrawl());
