// Static pages the edge shows a browser. They carry fixed text only: never the session state, close code, error
// message, request path or a credential.

export interface EdgePage {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export const RECONNECT_TEXT = "正在重新连接";
export const RETRY_TEXT = "重试";
export const UNAVAILABLE_TEXT = "服务暂时不可用";
export const BAD_GATEWAY_TEXT = "无法连接到你的电脑";
export const GATEWAY_TIMEOUT_TEXT = "连接超时";

function html(title: string, detail: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
html,body{margin:0;min-height:100%;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#f5f5f4;color:#1c1917}
body{display:grid;place-items:center;min-height:100vh}
main{display:grid;gap:16px;justify-items:start;max-width:22rem;padding:32px}
h1{margin:0;font-size:1.375rem;font-weight:600}
p{margin:0;line-height:1.5;color:#57534e}
button{font:inherit;padding:8px 20px;border:1px solid #1c1917;border-radius:6px;background:#1c1917;color:#fafaf9;cursor:pointer}
</style>
</head>
<body>
<main>
<h1>${title}</h1>
<p>${detail}</p>
<button type="button" onclick="location.reload()">${RETRY_TEXT}</button>
</main>
</body>
</html>
`;
}

function page(status: number, title: string, detail: string, extra: Record<string, string> = {}): EdgePage {
  return {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...extra,
    },
    body: html(title, detail),
  };
}

export function reconnectPage(): EdgePage {
  return page(503, RECONNECT_TEXT, "连接恢复后刷新页面即可继续。", { "retry-after": "2" });
}

export function unavailablePage(): EdgePage {
  return page(503, UNAVAILABLE_TEXT, "请稍后重试。");
}

export function badGatewayPage(): EdgePage {
  return page(502, BAD_GATEWAY_TEXT, "请稍后重试。");
}

export function gatewayTimeoutPage(): EdgePage {
  return page(504, GATEWAY_TIMEOUT_TEXT, "请稍后重试。");
}
