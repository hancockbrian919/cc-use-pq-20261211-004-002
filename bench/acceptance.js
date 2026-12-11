import assert from 'node:assert/strict';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { build } from './build.js';
import { handset, launch, measurements } from './browser.js';
import { gateway } from '../station/gateway.js';
import { Ledger } from '../station/ledger.js';
import { seed } from '../station/sample.js';
import { operator } from '../tests/workflow.js';

async function section(page, title, heading) {
  await page.getByRole('button', { name: title, exact: true }).click();
  await page.getByRole('heading', { name: heading, exact: true }).waitFor();
}

async function operation(page, title, fields, summary) {
  const form = page.locator('form').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
  for (const [name, value] of Object.entries(fields)) {
    const control = form.locator('[name="' + name + '"]');
    if (await control.evaluate(element => element.tagName === 'SELECT')) await control.selectOption(value);
    else await control.fill(value);
  }
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/api/commands') && response.status() === 201),
    form.getByRole('button', { name: title, exact: true }).click()
  ]);
  await page.locator('#workspace .meta').getByText(summary, { exact: false }).waitFor();
  await page.locator('#workspace .tablist button[aria-pressed="true"]').waitFor({ state: 'detached' });
}

async function operationVisible(page, title, fields, summary) {
  const form = page.locator('form').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
  for (const [name, value] of Object.entries(fields)) {
    const control = form.locator('[name="' + name + '"]');
    if (await control.evaluate(element => element.tagName === 'SELECT')) await control.selectOption(value);
    else await control.fill(value);
  }
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/api/commands') && response.status() === 201),
    form.getByRole('button', { name: title, exact: true }).click()
  ]);
  await page.locator('#workspace .meta').getByText(summary, { exact: false }).waitFor();
}

function seedSplitScenario(ledger) {
  const ops = operator(ledger, 'SETUP');
  const data = {
    seal: 'SEAL-SPLIT',
    items: [
      { id: 'LIST-G', label: '退税普货 / 彩妆盒', units: 2, grams: 600, regime: 'rebate', handling: 'general' },
      { id: 'LIST-C', label: '受限配件 / 合并包装', units: 1, grams: 900, regime: 'standard', handling: 'controlled' }
    ]
  };
  ops.box('BOX-SPLIT', data);
  ops.scan('BOX-SPLIT', 2100);
  ops.decide('BOX-SPLIT', 'LIST-G');
  ops.decide('BOX-SPLIT', 'LIST-C');
  ops.inspect('BOX-SPLIT', 'manual');
  ops.reserve('BOX-SPLIT', 'ZX-615');
}

async function run(browser, mode) {
  const ledger = new Ledger(':memory:', () => new Date('2026-12-11T04:00:00Z'));
  seed(ledger, 47);
  seedSplitScenario(ledger);
  const server = gateway(ledger, resolve('dist'));
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    const { context, page } = await handset(browser, origin);
    try {
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(origin + '/' + mode + '/');
      await page.getByRole('button', { name: 'BOX-001', exact: true }).waitFor();
      const initial = await measurements(page, 'queue-selectable');
      assert.equal(initial.api.requests, 1);
      assert.ok(initial.api.bytes <= 4096);
      assert.deepEqual(initial.resources.filter(resource => resource.path.startsWith('/api/')).map(r => r.path),
        ['/api/queue']);
      assert.equal(initial.scripts.requests, 1);
      assert.ok(initial.scripts.bytes > 0);
      if (mode === 'split') {
        assert.ok(initial.scripts.bytes <= 12.5 * 1024);
      }

      await page.getByRole('button', { name: 'BOX-001', exact: true }).click();
      await section(page, '仓内核对', '清单和封签');
      const warehouse = await measurements(page, 'warehouse-panel');
      const lookup = warehouse.resources.filter(resource => resource.path.startsWith('/api/')).map(r => r.path);
      assert.deepEqual(lookup, ['/api/queue', '/api/parcels/BOX-001']);
      if (mode === 'split') {
        assert.ok(warehouse.resources.some(resource => /\/warehouse-[\w-]+\.js$/.test(resource.path)));
        assert.ok(!warehouse.resources.some(resource => /\/(ramp|history|security|customs)-[\w-]+\.js$/.test(resource.path)));
      }

      await operation(page, '记录实扫', { grams: '2100', 'count-LIST-1': '2', 'count-LIST-2': '0' }, '实扫有差异');
      await section(page, '仓内核对', '清单和封签');
      assert.match(await page.locator('.danger').textContent(), /实扫差异/);
      await operation(page, '记录实扫', { grams: '2100', 'count-LIST-1': '2', 'count-LIST-2': '1' }, '待清单查验');
      await section(page, '清单查验', '逐份清单查验');
      await operation(page, '保存清单裁决', { id: 'LIST-1', reason: '查验到两件申报货物' }, '待清单查验');
      await section(page, '清单查验', '逐份清单查验');
      await operation(page, '保存清单裁决', { id: 'LIST-2', reason: '查验到一件申报货物' }, '待安检');
      await section(page, '航空安检', '整箱航空安检');
      await operation(page, '保存安检', { reason: '现场通道判图通过' }, '可预留');
      await section(page, '装载交接', '航班额度与装载');
      await page.getByText(/ZX-610 .*18000 g/).waitFor();
      await operation(page, '预留航班', { flight: 'ZX-610' }, '已预留');
      await section(page, '装载交接', '航班额度与装载');
      await operation(page, '确认交接', { receipt: 'RCPT-001' }, '已交接');
      await section(page, '装载交接', '已冻结的承运回执');
      const receipt = await page.locator('#workspace > .detail').innerText();
      assert.match(receipt, /RCPT-001/);
      assert.match(receipt, /查验到两件申报货物/);
      assert.match(receipt, /现场通道判图通过/);
      await section(page, '处理记录', '货箱操作历史');
      assert.match(await page.locator('#workspace > .detail').innerText(), /第 8 次变更 · 装载 · 交接/);
      const beforeEvidence = await measurements(page, 'handoff-and-history');
      assert.ok(!beforeEvidence.resources.some(resource => /history\/\d+$/.test(resource.path)));
      await page.getByRole('button', { name: '第 2 次变更 · 仓内 · 实扫' }).click();
      await page.getByRole('heading', { name: '第 2 次变更 · 仓内 · 实扫' }).waitFor();
      assert.match(await page.locator('#workspace .detail .detail').innerText(), /当时状态 实扫有差异/);
      await page.getByRole('button', { name: '航班交接单', exact: true }).click();
      await page.getByRole('heading', { name: '航班交接单' }).waitFor();
      const beforeReceipt = await measurements(page, 'manifest-selectable');
      assert.equal(beforeReceipt.resources.filter(resource => resource.path === '/api/receipts/RCPT-001').length, 1);
      await page.getByRole('button', { name: 'RCPT-001', exact: true }).click();
      await page.getByRole('heading', { name: '已冻结的承运回执' }).waitFor();
      const complete = await measurements(page, 'manifest-receipt');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

      // 现场拆封分运：已预留的多清单货箱不解除预留即可拆成续运件与留仓件。
      await page.goto(origin + '/' + mode + '/');
      await page.getByRole('button', { name: 'BOX-001', exact: true }).waitFor();
      await page.locator('#scan-input').fill('BOX-SPLIT');
      await page.locator('#find button').click();
      await page.getByRole('heading', { name: 'BOX-SPLIT', exact: true }).waitFor();
      await section(page, '现场拆封', '现场拆封分运');
      const splitPanel = await measurements(page, 'split-panel-ready');
      if (mode === 'split') {
        assert.ok(splitPanel.scripts.bytes <= 17 * 1024);
      }
      await operationVisible(page, '办理拆封分运', {
        sealContinue: 'SEAL-CONT-01',
        sealHold: 'SEAL-HOLD-01',
        'destination-LIST-G': 'continue',
        'destination-LIST-C': 'hold',
        reason: 'LIST-C 随附单证留仓暂扣补核'
      }, '待实扫');
      await page.getByRole('heading', { name: 'BOX-SPLIT-C', exact: true }).waitFor();
      await section(page, '仓内核对', '清单和封签');
      const detail = await page.locator('#workspace').innerText();
      assert.match(detail, /BOX-SPLIT-C/);
      assert.match(detail, /拆封来源箱 BOX-SPLIT/);

      // 续运件：新封签复秤实扫 → 普通货通道判图 → 承接原航班交接。
      await section(page, '仓内核对', '清单和封签');
      await operationVisible(page, '新封签复秤实扫', {
        seal: 'SEAL-CONT-01', grams: '1210', 'count-LIST-G': '2'
      }, '待安检');
      await section(page, '航空安检', '新封签重新安检');
      await operationVisible(page, '保存安检', { method: 'xray', reason: '拆封后普通货通道判图通过' }, '已预留');
      await section(page, '装载交接', '航班额度与装载');
      await operationVisible(page, '确认交接', { seal: 'SEAL-CONT-01', receipt: 'RCPT-SPLIT-C' }, '已交接');
      await section(page, '装载交接', '已冻结的承运回执');
      const splitReceipt = await page.locator('#workspace').innerText();
      assert.match(splitReceipt, /拆封来源箱 BOX-SPLIT/);
      assert.match(splitReceipt, /继承自 BOX-SPLIT/);

      // 留仓件：仍含受限清单，须人工复查并占用受限额度。
      await page.goto(origin + '/' + mode + '/');
      await page.getByRole('button', { name: 'BOX-001', exact: true }).waitFor();
      await page.locator('#scan-input').fill('BOX-SPLIT-H');
      await page.locator('#find button').click();
      await page.getByRole('heading', { name: 'BOX-SPLIT-H', exact: true }).waitFor();
      await section(page, '仓内核对', '清单和封签');
      await operationVisible(page, '新封签复秤实扫', {
        seal: 'SEAL-HOLD-01', grams: '905', 'count-LIST-C': '1'
      }, '待安检');
      await section(page, '航空安检', '新封签重新安检');
      await operationVisible(page, '保存安检', { method: 'manual', reason: '受限货人工复查通过' }, '可预留');
      await section(page, '装载交接', '航班额度与装载');
      await operationVisible(page, '预留航班', { flight: 'ZX-615' }, '已预留');
      await section(page, '装载交接', '航班额度与装载');
      await operationVisible(page, '确认交接', { seal: 'SEAL-HOLD-01', receipt: 'RCPT-SPLIT-H' }, '已交接');
      const splitDone = await measurements(page, 'split-flow-complete');
      assert.ok(splitDone.cls <= 0.05);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      assert.deepEqual(errors, []);
      return {
        initial, warehouse, complete, receipt,
        splitPanel, splitDone,
        handoff: ledger.receipt('RCPT-001'),
        splitHandoffs: [ledger.receipt('RCPT-SPLIT-C'), ledger.receipt('RCPT-SPLIT-H')],
        flights: ledger.flights()
      };    } finally {
      await context.close();
    }
  } finally {
    if (server.listening) {
      const closed = once(server, 'close');
      server.close();
      await closed;
    }
    ledger.close();
  }
}

await build();
const browser = await launch();
try {
  const split = await run(browser, 'split');
  const single = await run(browser, 'single');
  assert.ok(split.initial.scripts.bytes * 1.55 < single.initial.scripts.bytes);
  assert.ok(split.initial.scripts.bytes <= 12.5 * 1024);
  assert.deepEqual(split.handoff, single.handoff);
  assert.deepEqual(split.splitHandoffs, single.splitHandoffs);
  assert.deepEqual(split.flights, single.flights);
  assert.equal(split.receipt, single.receipt);
  assert.ok(split.splitPanel.scripts.bytes <= 17 * 1024);
  assert.ok(split.splitDone.cls <= 0.05);
  const report = {
    chromium: browser.version(),
    identicalHandoff: true,
    budgets: {
      queueJsBytes: split.initial.scripts.bytes,
      queueApiBytes: split.initial.api.bytes,
      splitStationJsBytes: split.splitPanel.scripts.bytes,
      splitFlowLayoutShift: split.splitDone.cls
    },
    profile: {
      split: [split.initial, split.warehouse, split.splitPanel, split.splitDone, split.complete],
      single: [single.initial, single.warehouse, single.splitPanel, single.splitDone, single.complete]
    }
  };
  console.log(JSON.stringify(report, null, 2));
} finally {
  await browser.close();
}
