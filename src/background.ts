const STORAGE_LAST_ERROR = "sellingCoachLastError";
const STORAGE_LAST_POST_AT = "sellingCoachLastPostAt";
const STORAGE_LAST_POST_INSERTED = "sellingCoachLastPostInserted";

const MAIN_HOOK_SCRIPT_ID = "shopee-selling-coach-main-hook";

type CaptureMsg = {
  kind: "category" | "item";
  url: string;
  body: unknown;
  capturedAt?: string;
  keywordRank?: number | null;
  planOnlyCreate?: boolean;
};

async function getConfig(): Promise<{ baseUrl: string; secret: string } | null> {
  const s = await chrome.storage.local.get(["homeAiBaseUrl", "extensionSecret"]);
  const baseUrl = (s.homeAiBaseUrl as string | undefined)?.replace(/\/$/, "");
  const secret = s.extensionSecret as string | undefined;
  if (!baseUrl || !secret) return null;
  return { baseUrl, secret };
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
  if (message?.type === "INJECT_MAIN" && sender.tab?.id != null) {
    chrome.scripting
      .executeScript({
        target: { tabId: sender.tab.id },
        files: ["dist/inject-main.js"],
        world: "MAIN",
      })
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (message?.type === "CAPTURE_BATCH") {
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
            "Missing Base URL or secret. Enter them in the popup.",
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
    const tabId = Number(message.tabId);
    if (!Number.isFinite(tabId)) {
      sendResponse({ ok: false, reason: "invalid_tab" });
      return false;
    }
    void runInitOrchestrator(tabId).then((res) => sendResponse(res));
    return true;
  }

  if (message?.type === "RESET_PLAN") {
    void postReset().then((res) => sendResponse(res));
    return true;
  }

  return false;
});
