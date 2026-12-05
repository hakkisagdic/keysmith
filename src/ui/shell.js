/**
 * The panel's one HTML frame: a dark page, the shared stylesheet and a small navigation bar that
 * the read-only screens (src/ui/screens-usage.js) sit inside. It renders strings only — no
 * request, no file and no key is read here.
 */

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Text for HTML, attribute and text alike. Non-strings are stringified, null is empty. */
export function escapeHtml(value) {
  if (value == null) return '';
  return String(value).replace(/[&<>"']/g, (c) => ESCAPES[c]);
}

/** The short name most call sites use. */
export const esc = escapeHtml;

const NAV = [
  { href: '/', id: 'status', label: 'Durum' },
  { href: '/usage', id: 'usage', label: 'Kullanım' },
];

/**
 * `{ title, active, body, viewer }` -> a full HTML document. `active` is the nav id of the open
 * screen; `viewer` is `{ fp, label }` of a scoped key, or null for an operator.
 */
export function renderShell({ title = 'keysmith', active = null, body = '', viewer = null } = {}) {
  const nav = NAV.map((item) => {
    const open = item.id === active;
    return `<a href="${esc(item.href)}"${open ? ' class="active" aria-current="page"' : ''}>${esc(item.label)}</a>`;
  }).join('');
  const viewerLine = viewer?.fp
    ? `<div class="sub">Görünüm: fp:${esc(viewer.fp)}${viewer.label ? ` (${esc(viewer.label)})` : ''}</div>`
    : '';
  return `<!doctype html>
<html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · keysmith</title>
<style>
 :root{color-scheme:dark} *{box-sizing:border-box}
 body{margin:0;padding:28px;background:#0d1017;color:#e6e9f0;font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}
 h1{font-size:20px;margin:0 0 10px} h1 span{color:#7c8cff}
 h2{font-size:13px;text-transform:uppercase;letter-spacing:.08em;color:#8891a6;margin:28px 0 10px}
 .top{display:flex;flex-wrap:wrap;gap:14px;align-items:baseline;margin-bottom:18px}
 nav{display:flex;gap:6px;flex-wrap:wrap}
 nav a{color:#9fb0d8;text-decoration:none;padding:3px 10px;border:1px solid #2e3a52;border-radius:99px}
 nav a.active{color:#0d1017;background:#7c8cff;border-color:#7c8cff}
 .sub{color:#8891a6;margin-bottom:18px}
 .grid{display:flex;flex-wrap:wrap;gap:10px}
 .card{background:#151a26;border:1px solid #232a3b;border-radius:8px;padding:10px 12px;min-width:170px}
 .card b{display:block;font-size:18px} .card small{color:#8891a6}
 .tabs,.windows{display:flex;gap:6px;flex-wrap:wrap;margin:0 0 12px}
 .tabs a,.windows a{color:#9fb0d8;text-decoration:none;padding:3px 10px;border:1px solid #2e3a52;border-radius:6px}
 .tabs a.active,.windows a.active{color:#0d1017;background:#7c8cff;border-color:#7c8cff}
 table{border-collapse:collapse;width:100%;font-size:13px} th,td{padding:6px 8px;border-bottom:1px solid #1e2433;text-align:left;vertical-align:top}
 .n{text-align:right} .bad{color:#ff7b7b} .ok{color:#6ee7a0} .muted{color:#8891a6}
 code{background:#151a26;padding:1px 5px;border-radius:4px}
 form.filters{display:flex;flex-wrap:wrap;gap:8px;align-items:end;margin:0 0 12px}
 label{display:flex;flex-direction:column;gap:3px;color:#8891a6;font-size:12px}
 input,button,select{font:inherit;color:inherit;background:#151a26;border:1px solid #2e3a52;border-radius:6px;padding:5px 8px}
 input{width:12em} button{cursor:pointer}
 .pager{display:flex;gap:6px;align-items:center;margin-top:10px}
 .pager a{color:#9fb0d8;text-decoration:none;padding:3px 9px;border:1px solid #2e3a52;border-radius:6px}
 .pager span{color:#8891a6}
 @media (max-width:520px){body{padding:16px}input{width:8em}table{font-size:12px}th,td{padding:4px 5px}}
</style></head>
<body>
<div class="top"><h1>key<span>smith</span></h1><nav>${nav}</nav></div>
${viewerLine}
${body}
</body></html>`;
}
