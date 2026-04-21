/**
 * Runs in the page MAIN world. Must be bundled as IIFE (no imports).
 */
interface Window {
  __SHOPEE_SELLING_COACH_HOOKED__?: boolean;
}

const MSG_TYPE = "SHOPEE_SELLING_COACH_CAPTURE";
const EXT_SOURCE = "shopee-selling-coach-ext";

function emit(kind: "category" | "item", url: string, body: unknown) {
  window.postMessage(
    {
      type: MSG_TYPE,
      source: EXT_SOURCE,
      kind,
      url,
      body,
      capturedAt: new Date().toISOString(),
    },
    "*"
  );
}

function classifyUrl(url: string): "category" | "item" | null {
  if (!url.includes("seller-coach")) return null;
  let path = url;
  try {
    path = url.includes("://")
      ? new URL(url, location.href).pathname
      : url.split("?")[0].split("#")[0];
  } catch {
    path = url.split("?")[0];
  }
  // Segment-based match so /categories does not false-match /category
  if (/\/category(\/|$|\?)/i.test(path)) return "category";
  if (/\/item(\/|$|\?)/i.test(path)) return "item";
  return null;
}

function tryEmitFromUrl(url: string, text: string) {
  const kind = classifyUrl(url);
  if (!kind) return;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = { _raw: text };
  }
  emit(kind, url, body);
}

if (!window.__SHOPEE_SELLING_COACH_HOOKED__) {
  window.__SHOPEE_SELLING_COACH_HOOKED__ = true;

  const origFetch = window.fetch.bind(window);
  window.fetch = async function (
    input: RequestInfo | URL,
    init?: RequestInit
  ): Promise<Response> {
    const res = await origFetch(input, init);
    try {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (!url || !url.includes("seller-coach")) return res;
      const clone = res.clone();
      void clone.text().then((text) => {
        tryEmitFromUrl(url, text);
      });
    } catch {
      /* ignore */
    }
    return res;
  };

  const XHR = window.XMLHttpRequest;
  const origOpen = XHR.prototype.open;
  const origSend = XHR.prototype.send;

  XHR.prototype.open = function (
    method: string,
    url: string | URL,
    async?: boolean,
    username?: string | null,
    password?: string | null
  ) {
    (this as XMLHttpRequest & { __scoach_url?: string }).__scoach_url =
      typeof url === "string" ? url : url.href;
    return origOpen.call(this, method, url, async ?? true, username, password);
  };

  XHR.prototype.send = function (
    body?: Document | XMLHttpRequestBodyInit | null
  ) {
    const xhr = this as XMLHttpRequest & { __scoach_url?: string };
    const url = xhr.__scoach_url;
    if (url && url.includes("seller-coach")) {
      xhr.addEventListener("load", function () {
        try {
          tryEmitFromUrl(url, xhr.responseText);
        } catch {
          /* ignore */
        }
      });
    }
    return origSend.call(this, body);
  };
}
