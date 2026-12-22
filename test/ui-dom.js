// Runs the panel page's own inline script against a running panel: a DOM just large enough for
// the elements the script builds, and a `fetch` that sends real requests with the session's cookie.
import vm from 'node:vm';

class Node {
  constructor(tag, text = '') {
    Object.assign(this, { tag, text, parent: null, children: [], attrs: {}, listeners: {}, className: '', disabled: false, checked: false });
  }

  get textContent() {
    return this.tag === '#text' ? this.text : this.children.map((c) => c.textContent).join('');
  }

  set textContent(v) {
    this.replaceChildren(String(v));
  }

  get value() {
    return this.typed ?? (this.tag === 'select' ? this.children[0]?.value : '') ?? '';
  }

  set value(v) {
    this.typed = String(v);
  }

  append(...items) {
    for (const item of items) {
      const child = item instanceof Node ? item : new Node('#text', String(item));
      child.parent = this;
      this.children.push(child);
    }
  }

  appendChild(child) {
    if (!(child instanceof Node)) throw new TypeError('appendChild takes a node');
    this.append(child);
    return child;
  }

  replaceChildren(...items) {
    this.children = [];
    this.append(...items);
  }

  setAttribute(k, v) {
    this.attrs[k] = String(v);
  }

  getAttribute(k) {
    return this.attrs[k] ?? null;
  }

  addEventListener(type, fn) {
    (this.listeners[type] ??= []).push(fn);
  }

  focus() {}

  emit(type, event = {}) {
    for (const fn of this.listeners[type] ?? []) fn({ preventDefault() {}, ...event });
  }

  /** A click, and the submit a browser makes of it on a form's submit button. */
  click() {
    if (this.disabled) throw new Error(`"${this.textContent}" is disabled`);
    this.emit('click');
    if (this.type !== 'submit') return;
    let form = this.parent;
    while (form && form.tag !== 'form') form = form.parent;
    form?.emit('submit');
  }

  all(tag, text) {
    const own = this.tag === tag && (text === undefined || this.textContent === text) ? [this] : [];
    return own.concat(this.children.flatMap((c) => c.all(tag, text)));
  }
}

/** Open the page as `cookie`'s session. `settle()` resolves when no request is in flight. */
export async function openPage(panel, cookie, { wait = true } = {}) {
  const html = (await panel.req('GET', '/ui', { headers: { cookie } })).text;
  const tabs = [...html.matchAll(/<button type="button" data-v="(\w+)"/g)].map(([, v]) => {
    const b = new Node('button');
    b.setAttribute('data-v', v);
    return b;
  });
  const byId = { main: new Node('div'), who: new Node('span'), logout: new Node('button') };
  const requests = [];
  let inFlight = 0;
  const fetch = async (url, { method = 'GET', headers = {}, body = null } = {}) => {
    requests.push({ method, url, body: body && JSON.parse(body) });
    inFlight++;
    try {
      const r = await panel.req(method, url, { headers: { ...headers, cookie, origin: panel.origin }, body });
      return { status: r.status, ok: r.status < 300, json: async () => r.json() };
    } finally {
      inFlight--;
    }
  };
  const settle = async () => {
    for (let quiet = 0; quiet < 3; quiet = inFlight ? 0 : quiet + 1) await new Promise((r) => setImmediate(r));
  };
  vm.runInNewContext(/<script>([\s\S]*?)<\/script>/.exec(html)[1], {
    document: {
      createElement: (tag) => new Node(tag),
      createTextNode: (text) => new Node('#text', String(text)),
      getElementById: (id) => byId[id],
      querySelectorAll: () => tabs,
    },
    fetch,
    location: { reload() {} },
    setInterval() {},
    URLSearchParams,
  });
  if (wait) await settle();
  const click = (view) => tabs.find((b) => b.getAttribute('data-v') === view).click();
  return {
    click,
    main: byId.main,
    logout: byId.logout,
    settle,
    posts: () => requests.filter((r) => r.method === 'POST'),
    async open(view) {
      click(view);
      await settle();
    },
  };
}
