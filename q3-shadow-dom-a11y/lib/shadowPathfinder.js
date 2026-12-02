// Q3 – Resilient pathfinding through deeply nested (including CLOSED) shadow roots.
// Never uses class names. Anchors are: custom-element tag path (stable public API of web components),
// ARIA role, and the semantic data-qa-state contract.
//
// Strategy A – attachShadow interception (in-page JS):
//   addInitScript runs before any app script; it wraps Element.prototype.attachShadow and keeps a private
//   WeakMap host -> ShadowRoot, so closed roots remain reachable for the test only. A recursive walker then
//   descends open roots (host.shadowRoot) and sealed roots (registry) with a semantic predicate.
// Strategy B – CDP DOM pierce (no page JS needed):
//   DOM.getDocument({ depth: -1, pierce: true }) returns closed shadow roots too. We search the node tree by
//   tag path + attributes and click through the box model.
// Strategy C – Accessibility tree (CDP Accessibility.getFullAXTree):
//   The browser AX tree flattens shadow boundaries. Find role=button whose DOM ancestors include the expected
//   custom-element chain, then click via backendDOMNodeId.

const HOOK_SCRIPT = () => {
  const registry = new WeakMap();
  const original = Element.prototype.attachShadow;
  Object.defineProperty(Element.prototype, 'attachShadow', {
    configurable: true,
    value: function (init) { const root = original.call(this, init); registry.set(this, root); return root; },
  });
  // non-enumerable, symbol-keyed accessor so the app cannot observe it by accident
  Object.defineProperty(window, Symbol.for('qa.shadowRegistry'), { value: registry });
};

/** Runs in the page. `spec` = { hostPath: [tag...], role, attrs: {name: value} } */
function deepFindInPage(spec) {
  const registry = window[Symbol.for('qa.shadowRegistry')];
  const rootOf = (el) => el.shadowRoot || (registry && registry.get(el)) || null;
  const roleOf = (el) => el.getAttribute('role') || ({ BUTTON: 'button', A: 'link', INPUT: 'textbox' }[el.tagName] || null);
  const results = [];

  function walk(node, hostChain) {
    for (const el of node.querySelectorAll('*')) {
      const tag = el.tagName.toLowerCase();
      const okRole = !spec.role || roleOf(el) === spec.role;
      const okAttrs = Object.entries(spec.attrs || {}).every(([k, v]) => el.getAttribute(k) === v);
      const okPath = spec.hostPath.every((t, i) => hostChain[i] === t) && hostChain.length === spec.hostPath.length;
      if (okRole && okAttrs && okPath) results.push(el);
      const sr = rootOf(el);
      if (sr) walk(sr, [...hostChain, tag]);
    }
  }
  walk(document, []);
  return results;
}

class ShadowPathfinder {
  /** @param {import('playwright').Page} page */
  constructor(page) { this.page = page; this.cdp = null; }

  static async installHook(contextOrPage) { await contextOrPage.addInitScript(HOOK_SCRIPT); }

  async _cdp() { if (!this.cdp) this.cdp = await this.page.context().newCDPSession(this.page); return this.cdp; }

  // ---------- Strategy A ----------
  async findViaHook(spec) {
    const handle = await this.page.evaluateHandle(
      ([fnSrc, s]) => { const f = new Function(`return (${fnSrc})`)(); const r = f(s); return r.length === 1 ? r[0] : null; },
      [deepFindInPage.toString(), spec]);
    const el = handle.asElement();
    if (!el) throw new Error('Strategy A: target not found or not unique');
    return el; // Playwright ElementHandle (works across closed roots)
  }

  // ---------- Strategy B ----------
  async findViaCdpPierce(spec) {
    const cdp = await this._cdp();
    const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
    const hits = [];
    const attrsOf = (n) => { const o = {}; const a = n.attributes || []; for (let i = 0; i < a.length; i += 2) o[a[i]] = a[i + 1]; return o; };
    const visit = (n, chain) => {
      const tag = (n.localName || '').toLowerCase();
      if (n.nodeType === 1) {
        const a = attrsOf(n);
        const role = a.role || (tag === 'button' ? 'button' : null);
        const okPath = chain.length === spec.hostPath.length && spec.hostPath.every((t, i) => chain[i] === t);
        if ((!spec.role || role === spec.role) && Object.entries(spec.attrs || {}).every(([k, v]) => a[k] === v) && okPath) hits.push(n);
      }
      for (const c of n.children || []) visit(c, chain);
      for (const sr of n.shadowRoots || []) visit(sr, [...chain, tag]); // includes shadowRootType: "closed"
    };
    visit(root, []);
    if (hits.length !== 1) throw new Error(`Strategy B: expected 1 match, got ${hits.length}`);
    return { backendNodeId: hits[0].backendNodeId };
  }

  // ---------- Strategy C ----------
  async findViaAxTree(spec) {
    const cdp = await this._cdp();
    await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
    const { nodes } = await cdp.send('Accessibility.getFullAXTree');
    const candidates = nodes.filter((n) => !n.ignored && n.role && n.role.value === spec.role && n.backendDOMNodeId);
    const matches = [];
    for (const n of candidates) {
      const { node } = await cdp.send('DOM.describeNode', { backendNodeId: n.backendDOMNodeId });
      const a = {}; for (let i = 0; i < (node.attributes || []).length; i += 2) a[node.attributes[i]] = node.attributes[i + 1];
      const enabled = !(n.properties || []).some((p) => p.name === 'disabled' && p.value.value === true);
      if (enabled && Object.entries(spec.attrs || {}).every(([k, v]) => a[k] === v)) matches.push({ backendNodeId: n.backendDOMNodeId, axNodeId: n.nodeId, role: n.role.value });
    }
    if (matches.length !== 1) throw new Error(`Strategy C: expected 1 match, got ${matches.length}`);
    return matches[0];
  }

  async clickBackendNode(backendNodeId) {
    const cdp = await this._cdp();
    await cdp.send('DOM.scrollIntoViewIfNeeded', { backendNodeId });
    const { model } = await cdp.send('DOM.getBoxModel', { backendNodeId });
    const q = model.content; // [x1,y1,x2,y2,x3,y3,x4,y4]
    const x = (q[0] + q[2] + q[4] + q[6]) / 4, y = (q[1] + q[3] + q[5] + q[7]) / 4;
    await this.page.mouse.click(x, y);
    return { x, y };
  }

  /** Reads aria-live status regions from the AX tree (state verification without DOM text/CSS locators). */
  async readLiveRegions() {
    const cdp = await this._cdp();
    const { nodes } = await cdp.send('Accessibility.getFullAXTree');
    const byId = new Map(nodes.map((n) => [n.nodeId, n]));
    const textOf = (n) => (n.childIds || []).map((id) => byId.get(id)).filter(Boolean)
      .map((c) => (c.role?.value === 'StaticText' ? c.name?.value || '' : textOf(c))).join('');
    return nodes.filter((n) => n.role && n.role.value === 'status').map((n) => ({
      live: (n.properties || []).find((p) => p.name === 'live')?.value.value,
      announcement: textOf(n),
    }));
  }
}

module.exports = { ShadowPathfinder, deepFindInPage, HOOK_SCRIPT };
