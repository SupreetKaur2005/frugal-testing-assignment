// Q3 – Sealed closed-boundary Shadow DOM pathfinding
// Run: npm run test:q3
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { chromium } = require('playwright');
const { ShadowPathfinder } = require('../lib/shadowPathfinder');

const URL = 'file://' + path.join(__dirname, '..', 'public', 'index.html');
const TARGET = {
  hostPath: ['enterprise-portal', 'payment-terminal', 'security-sandbox'], // stable custom-element contract
  role: 'button',
  attrs: { 'data-qa-state': 'unlocked-token' },
};
let browser;
before(async () => { browser = await chromium.launch({ headless: process.env.HEADED !== '1' }); });
after(async () => { await browser?.close(); });

async function freshPage({ hook }) {
  const ctx = await browser.newContext();
  if (hook) await ShadowPathfinder.installHook(ctx);
  const page = await ctx.newPage();
  await page.goto(URL);
  return page;
}

describe('Q3 shadow DOM piercing', () => {
  test('baseline: standard CSS / role locators cannot cross the CLOSED root', async () => {
    const page = await freshPage({ hook: false });
    const css = await page.locator('[data-qa-state="unlocked-token"]').count();
    const role = await page.getByRole('button').count();
    const hostRoot = await page.evaluate(() => document.querySelector('enterprise-portal').shadowRoot.querySelector('payment-terminal').shadowRoot);
    console.log(`   playwright css count=${css}, getByRole count=${role}, payment-terminal.shadowRoot=${hostRoot}`);
    assert.equal(css, 0); assert.equal(role, 0); assert.equal(hostRoot, null);
    await page.context().close();
  });

  test('obfuscated classes regenerate on every reload, yet all 3 strategies resolve the same node', async () => {
    const classes = new Set();
    for (let i = 1; i <= 3; i++) {
      const page = await freshPage({ hook: true });
      const pf = new ShadowPathfinder(page);
      classes.add(await page.evaluate(() => document.querySelector('enterprise-portal').shadowRoot.querySelector('payment-terminal').className));

      const a = await pf.findViaHook(TARGET);                    // Strategy A
      const b = await pf.findViaCdpPierce(TARGET);               // Strategy B
      const c = await pf.findViaAxTree(TARGET);                  // Strategy C
      const aState = await a.evaluate((el) => el.getAttribute('data-qa-state'));
      console.log(`   reload #${i}: A=handle(${aState})  B=backendNodeId ${b.backendNodeId}  C=backendNodeId ${c.backendNodeId} (ax ${c.axNodeId})`);
      assert.equal(aState, 'unlocked-token');
      assert.equal(b.backendNodeId, c.backendNodeId, 'CDP pierce and AX tree must agree');
      await page.context().close();
    }
    console.log('   payment-terminal classes seen:', [...classes].join(', '));
    assert.equal(classes.size, 3, 'class string must differ on every load');
  });

  test('click through the sealed boundary via AX tree node and verify via aria-live region', async () => {
    const page = await freshPage({ hook: false }); // no JS hook needed for CDP/AX strategy
    const pf = new ShadowPathfinder(page);
    const before = await pf.readLiveRegions();
    const target = await pf.findViaAxTree(TARGET);
    const at = await pf.clickBackendNode(target.backendNodeId);
    const afterRegions = await pf.readLiveRegions();
    console.log(`   clicked at (${at.x.toFixed(0)},${at.y.toFixed(0)}); live region before=${JSON.stringify(before)} after=${JSON.stringify(afterRegions)}`);
    assert.equal(afterRegions[0].live, 'polite');
    assert.ok(afterRegions[0].announcement.length > 0, 'aria-live region must announce the state change');
    assert.equal(await page.title(), 'AUTHORIZED');
    await page.context().close();
  });

  test('Strategy A handle can also act through the sealed boundary', async () => {
    const page = await freshPage({ hook: true });
    const el = await new ShadowPathfinder(page).findViaHook(TARGET);
    await el.click();
    assert.equal(await page.title(), 'AUTHORIZED');
    await page.context().close();
  });
});
