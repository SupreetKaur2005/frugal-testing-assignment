# Q3 – Sealed Closed-Boundary Shadow DOM Pathfinding & Accessibility Tree Refactoring

`public/index.html` reproduces the exact structure from the brief: `enterprise-portal` (open root) → `payment-terminal` (**closed** root) → `security-sandbox` (open root) → `button[data-qa-state="unlocked-token"]`. Every class string is regenerated on every load.

## Run
```bash
npm install && npx playwright install chromium
npm run test:q3
```

## Strategy (no classes, no XPath, no text)
Anchors used: the **custom-element tag path** (`enterprise-portal > payment-terminal > security-sandbox`), which is the component's public contract and survives obfuscation, plus the **ARIA role** and the **`data-qa-state`** test contract.

| | How | When to use |
|---|---|---|
| **A. attachShadow interception** | `addInitScript` wraps `Element.prototype.attachShadow` before the app runs and stores each host → root pair in a private `WeakMap`. A recursive walker descends `host.shadowRoot` (open) or the registry (closed) and matches the semantic predicate. | Any framework, any browser. Must be installed before navigation. |
| **B. CDP DOM pierce** | `DOM.getDocument({depth:-1, pierce:true})` also returns closed roots. Walk `children` + `shadowRoots`, match tag path + attributes, then click via `DOM.getBoxModel`. | Chromium only. No page JS involved. |
| **C. Accessibility tree** | `Accessibility.getFullAXTree` flattens all shadow boundaries. Find enabled `role=button` nodes, filter by the QA contract, click via `backendDOMNodeId`, then verify through the `aria-live` status region. | Most resilient. This is the same model the CoT prompt is built on. |

Pseudocode (Strategy A):
```
hook attachShadow -> registry[host] = root
find(node, chain):
  for el in node.querySelectorAll('*'):
     if role(el)==spec.role and attrs match and chain==spec.hostPath: yield el
     root = el.shadowRoot ?? registry[el]
     if root: find(root, chain + [el.tagName])
assert exactly one match (ambiguity = failure, never "first match")
```

## Test evidence (4 tests)
1. Baseline: Playwright CSS / `getByRole` find **0** elements, and `payment-terminal.shadowRoot === null`
2. Three reloads give three different obfuscated classes, yet A, B and C resolve the same node (B and C give the same `backendNodeId`)
3. A click through the AX node is verified by the `aria-live="polite"` region announcement
4. A Strategy A handle can click through the sealed boundary

The prompt-architecture deliverable is in `prompts/ax-tree-cot-system-prompt.md`.
