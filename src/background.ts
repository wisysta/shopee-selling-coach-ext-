const STORAGE_LAST_ERROR = "sellingCoachLastError";
const STORAGE_LAST_POST_AT = "sellingCoachLastPostAt";
const STORAGE_LAST_POST_INSERTED = "sellingCoachLastPostInserted";

const MAIN_HOOK_SCRIPT_ID = "shopee-selling-coach-main-hook";
const SHOPEE_ORIGIN = "https://banhang.shopee.vn";

type CaptureMsg = {
  kind: "category" | "item";
  url: string;
  body: unknown;
  capturedAt?: string;
  keywordRank?: number | null;
  planOnlyCreate?: boolean;
};

/** Must be called from our own extension (popup/content). Blocks cross-extension calls. */
function isInternalSender(sender: chrome.runtime.MessageSender): boolean {
  return sender.id === chrome.runtime.id;
}

/** The caller must be a content script attached to a banhang.shopee.vn tab. */
function isShopeeTabSender(sender: chrome.runtime.MessageSender): boolean {
  const url = sender.tab?.url;
  return (
    isInternalSender(sender) &&
    sender.tab?.id != null &&
    typeof url === "string" &&
    url.startsWith(`${SHOPEE_ORIGIN}/`)
  );
}

async function isShopeeTab(tabId: number): Promise<boolean> {
  try {
    const t = await chrome.tabs.get(tabId);
    return Boolean(t?.url?.startsWith(`${SHOPEE_ORIGIN}/`));
  } catch {
    return false;
  }
}

/**
 * Validates the user-entered Base URL so a typo cannot send the Bearer token
 * to an arbitrary origin. We only require a parseable http(s) URL; manifest
 * `host_permissions` already constrains which hosts the extension can call.
 */
function isValidBaseUrl(raw: string | undefined | null): raw is string {
  if (!raw) return false;
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

async function getConfig(): Promise<{ baseUrl: string; secret: string } | null> {
  const s = await chrome.storage.local.get(["homeAiBaseUrl", "extensionSecret"]);
  const raw = (s.homeAiBaseUrl as string | undefined)?.trim().replace(/\/$/, "");
  const secret = s.extensionSecret as string | undefined;
  if (!raw || !secret) return null;
  if (!isValidBaseUrl(raw)) return null;
  return { baseUrl: raw, secret };
}

async function registerMainWorldHookAtDocumentStart() {
  if (!chrome.scripting?.registerContentScripts) return;
  try {
    await chrome.scripting.unregisterContentScripts({
      ids: [MAIN_HOOK_SCRIPT_ID],
    });
  } catch {
    /* May not exist on first install */
  }
  await chrome.scripting.registerContentScripts([
    {
      id: MAIN_HOOK_SCRIPT_ID,
      matches: ["https://banhang.shopee.vn/*"],
      js: ["dist/inject-main.js"],
      runAt: "document_start",
      world: "MAIN",
      persistAcrossSessions: true,
    },
  ]);
}

chrome.runtime.onInstalled.addListener(() => {
  void registerMainWorldHookAtDocumentStart();
});
void registerMainWorldHookAtDocumentStart();

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function reloadAndWaitComplete(
  tabId: number,
  timeoutMs = 20000
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timer);
      resolve(ok);
    };
    const onUpdated = (
      updatedTabId: number,
      info: chrome.tabs.TabChangeInfo
    ) => {
      if (updatedTabId !== tabId) return;
      if (info.status === "complete") finish(true);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.reload(tabId).catch(() => finish(false));
  });
}

async function sendToTabWithRetry(
  tabId: number,
  message: unknown,
  retries = 12,
  delayMs = 400
): Promise<boolean> {
  for (let i = 0; i < retries; i++) {
    try {
      await chrome.tabs.sendMessage(tabId, message);
      return true;
    } catch {
      await sleep(delayMs);
    }
  }
  return false;
}

async function postReset(): Promise<
  { ok: true; deleted: number } | { ok: false; reason: string }
> {
  const cfg = await getConfig();
  if (!cfg) return { ok: false, reason: "no_config" };
  try {
    const res = await fetch(`${cfg.baseUrl}/api/selling-coach/reset`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cfg.secret}`,
      },
      body: "{}",
    });
    const text = await res.text();
    if (res.status !== 201) {
      await chrome.storage.local.set({
        [STORAGE_LAST_ERROR]: `reset ${res.status}: ${text.slice(0, 200)}`,
      });
      return { ok: false, reason: `reset_${res.status}` };
    }
    let deleted = 0;
    try {
      const j = JSON.parse(text) as { deleted?: number };
      if (typeof j.deleted === "number") deleted = j.deleted;
    } catch {
      /* ignore */
    }
    await chrome.storage.local.set({ [STORAGE_LAST_ERROR]: "" });
    return { ok: true, deleted };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await chrome.storage.local.set({
      [STORAGE_LAST_ERROR]: `reset network error: ${msg}`,
    });
    return { ok: false, reason: msg };
  }
}

/**
 * Initialize orchestration in the background so it runs even if the popup closes.
 * RESET → tab reload → wait for content script → send INIT.
 */
async function runInitOrchestrator(
  tabId: number
): Promise<{ ok: boolean; reason?: string; deleted?: number }> {
  const reset = await postReset();
  if (!reset.ok) return { ok: false, reason: reset.reason };

  const reloaded = await reloadAndWaitComplete(tabId);
  if (!reloaded) {
    await chrome.storage.local.set({
      [STORAGE_LAST_ERROR]:
        "Could not confirm tab reload finished. Try again.",
    });
    return { ok: false, reason: "reload_timeout" };
  }

  // Allow time for content script + inject-main to hook category API.
  await sleep(600);
  const delivered = await sendToTabWithRetry(tabId, { type: "INIT" });
  if (!delivered) {
    await chrome.storage.local.set({
      [STORAGE_LAST_ERROR]:
        "Could not deliver INIT to the content script. Reload the page and try again.",
    });
    return { ok: false, reason: "content_unreachable" };
  }
  return { ok: true, deleted: reset.deleted };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Cross-extension messages would still go through onMessageExternal (not this
  // listener) unless externally_connectable is set, but we defence-in-depth
  // reject any non-internal sender anyway.
  if (!isInternalSender(sender)) {
    sendResponse({ ok: false, reason: "forbidden_sender" });
    return false;
  }

  if (message?.type === "INJECT_MAIN") {
    if (!isShopeeTabSender(sender)) {
      sendResponse({ ok: false, reason: "forbidden_tab" });
      return false;
    }
    chrome.scripting
      .executeScript({
        target: { tabId: sender.tab!.id! },
        files: ["dist/inject-main.js"],
        world: "MAIN",
      })
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (message?.type === "CAPTURE_BATCH") {
    if (!isShopeeTabSender(sender)) {
      sendResponse({ ok: false, reason: "forbidden_tab" });
      return false;
    }
    void (async () => {
      const events = (message.events ?? []) as CaptureMsg[];
      if (events.length === 0) {
        sendResponse({ ok: true, inserted: 0 });
        return;
      }
      const cfg = await getConfig();
      if (!cfg) {
        await chrome.storage.local.set({
          [STORAGE_LAST_ERROR]:
            "Missing or invalid Base URL / secret. Open the popup and re-enter.",
        });
        sendResponse({ ok: false, reason: "no_config" });
        return;
      }
      const payload = events.map((e) => ({
        kind: e.kind,
        url: e.url,
        body: e.body,
        capturedAt: e.capturedAt ?? new Date().toISOString(),
        ...(e.keywordRank != null ? { keywordRank: e.keywordRank } : {}),
        ...(e.planOnlyCreate ? { planOnlyCreate: true } : {}),
      }));
      try {
        const res = await fetch(`${cfg.baseUrl}/api/selling-coach/ingest`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${cfg.secret}`,
          },
          body: JSON.stringify({ events: payload }),
        });
        const text = await res.text();

        let plannedUpserts = 0;
        let itemUpdated = 0;
        let itemSkipped = 0;
        try {
          const j = JSON.parse(text) as {
            plannedUpserts?: number;
            itemUpdated?: number;
            itemSkipped?: number;
          };
          plannedUpserts = typeof j.plannedUpserts === "number" ? j.plannedUpserts : 0;
          itemUpdated = typeof j.itemUpdated === "number" ? j.itemUpdated : 0;
          itemSkipped = typeof j.itemSkipped === "number" ? j.itemSkipped : 0;
        } catch {
          /* ignore */
        }
        const inserted = plannedUpserts + itemUpdated;

        // 201 = at least one DB write. 409 = reached server but nothing changed
        // (e.g. plan already exists during re-init scan, or item already captured
        // during an auto-fired re-request after restart). Both are acceptable
        // for the caller; callers that need "new plans must exist" verify via
        // /status, not via this boolean.
        const serverOk = res.status === 201 || res.status === 409;
        if (!serverOk) {
          await chrome.storage.local.set({
            [STORAGE_LAST_ERROR]:
              `ingest ${res.status}: planned=${plannedUpserts}, itemUpdated=${itemUpdated}, skipped=${itemSkipped}. ` +
              text.slice(0, 200),
          });
          sendResponse({ ok: false, status: res.status, inserted: 0 });
          return;
        }

        // Only clear last error on an actual write; on 409 keep prior error (if any) untouched.
        const storageUpdate: Record<string, unknown> = {
          [STORAGE_LAST_POST_AT]: new Date().toISOString(),
          [STORAGE_LAST_POST_INSERTED]: inserted,
        };
        if (res.status === 201) storageUpdate[STORAGE_LAST_ERROR] = "";
        await chrome.storage.local.set(storageUpdate);
        sendResponse({ ok: true, inserted, status: res.status });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        await chrome.storage.local.set({
          [STORAGE_LAST_ERROR]: `ingest network error: ${msg}`,
        });
        sendResponse({ ok: false, reason: msg });
      }
    })();
    return true;
  }

  if (message?.type === "START_INIT") {
    // Must come from our popup (no sender.tab) targeting a shopee tab.
    if (sender.tab) {
      sendResponse({ ok: false, reason: "forbidden_sender" });
      return false;
    }
    const tabId = Number(message.tabId);
    if (!Number.isFinite(tabId)) {
      sendResponse({ ok: false, reason: "invalid_tab" });
      return false;
    }
    void (async () => {
      if (!(await isShopeeTab(tabId))) {
        sendResponse({ ok: false, reason: "not_shopee_tab" });
        return;
      }
      const res = await runInitOrchestrator(tabId);
      sendResponse(res);
    })();
    return true;
  }

  if (message?.type === "RESET_PLAN") {
    // Popup-only action.
    if (sender.tab) {
      sendResponse({ ok: false, reason: "forbidden_sender" });
      return false;
    }
    void postReset().then((res) => sendResponse(res));
    return true;
  }

  return false;
});
