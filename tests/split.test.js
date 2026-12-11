import assert from 'node:assert/strict';
import { test } from 'node:test';
import { demoData } from '../station/sample.js';
import { fixture, refuses } from './workflow.js';

function mixedBox() {
  const data = demoData();
  data.items[0].id = 'LIST-G';
  data.items[1].id = 'LIST-C';
  data.items[1].handling = 'controlled';
  data.seal = 'SEAL-MIX';
  return data;
}

function splitLines() {
  return [
    { id: 'LIST-G', destination: 'continue' },
    { id: 'LIST-C', destination: 'hold' }
  ];
}

function splitCommand(submit, id, overrides = {}) {
  return submit(id, 'split', {
    sealContinue: 'SEAL-CONT',
    sealHold: 'SEAL-HOLD',
    lines: splitLines(),
    reason: 'LIST-C 随附单证留仓暂扣补核',
    ...overrides
  });
}

function readyMixedBox(ops, id = 'BOX-MIX', reserve = true) {
  ops.box(id, mixedBox());
  ops.scan(id, 2100);
  ops.decide(id, 'LIST-G');
  ops.decide(id, 'LIST-C');
  ops.inspect(id, 'manual');
  if (reserve) ops.reserve(id, 'ZX-610');
}

test('split conserves lines, units and declared grams and issues two distinct fresh seals', context => {
  const { box, scan, decide, inspect, submit, ledger } = fixture();
  context.after(() => ledger.close());
  readyMixedBox({ box, scan, decide, inspect, submit }, 'BOX-MIX', false);
  const result = splitCommand(submit, 'BOX-MIX');
  assert.deepEqual(result.pieces.map(piece => piece.id), ['BOX-MIX-C', 'BOX-MIX-H']);
  const source = ledger.detail('BOX-MIX');
  const cont = ledger.detail('BOX-MIX-C');
  const hold = ledger.detail('BOX-MIX-H');
  assert.equal(source.stage, 'split');
  assert.deepEqual(source.splitInto, ['BOX-MIX-C', 'BOX-MIX-H']);
  const mass = items => items.reduce((sum, item) => sum + item.units * item.grams, 0);
  assert.equal(mass(cont.items) + mass(hold.items), mass(source.items));
  assert.deepEqual([...cont.items, ...hold.items].map(item => item.id).sort(),
    source.items.map(item => item.id).sort());
  assert.equal(cont.seal, 'SEAL-CONT');
  assert.equal(hold.seal, 'SEAL-HOLD');
  assert.notEqual(cont.seal, source.seal);
  assert.notEqual(hold.seal, source.seal);
  // A split terminal can never be split again; seal rules are validated on fresh parcels below.
  refuses(() => splitCommand(submit, 'BOX-MIX', { sealHold: 'SEAL-CONT' }), 'PARCEL_LOCKED');

  const second = demoData();
  second.seal = 'SEAL-TWO';
  box('BOX-TWO', second);
  scan('BOX-TWO');
  decide('BOX-TWO', 'LIST-1');
  decide('BOX-TWO', 'LIST-2');
  inspect('BOX-TWO');
  refuses(() => submit('BOX-TWO', 'split', {
    sealContinue: 'SEAL-DUP', sealHold: 'SEAL-DUP',
    lines: [{ id: 'LIST-1', destination: 'continue' }, { id: 'LIST-2', destination: 'hold' }],
    reason: '封签重号'
  }), 'SPLIT_SEAL_DUPLICATE');
  refuses(() => submit('BOX-TWO', 'split', {
    sealContinue: 'SEAL-TWO', sealHold: 'SEAL-H2',
    lines: [{ id: 'LIST-1', destination: 'continue' }, { id: 'LIST-2', destination: 'hold' }],
    reason: '沿用原封签'
  }), 'SPLIT_SEAL_REUSED');
  refuses(() => submit('BOX-TWO', 'split', {
    sealContinue: 'SEAL-C2', sealHold: 'SEAL-H2',
    lines: [{ id: 'LIST-1', destination: 'continue' }, { id: 'LIST-1', destination: 'hold' }],
    reason: '清单映射错误'
  }), 'UNKNOWN_OR_DUPLICATE_SPLIT_LINE');
  refuses(() => submit('BOX-TWO', 'split', {
    sealContinue: 'SEAL-C2', sealHold: 'SEAL-H2',
    lines: [{ id: 'LIST-1', destination: 'continue' }, { id: 'LIST-2', destination: 'continue' }],
    reason: '缺少留仓件'
  }), 'SPLIT_BOTH_PIECES');
});

test('customs conclusions are inherited per declaration while whole-box inspections are voided', context => {
  const { box, scan, decide, inspect, submit, ledger } = fixture();
  context.after(() => ledger.close());
  readyMixedBox({ box, scan, decide, inspect, submit }, 'BOX-MIX', false);
  splitCommand(submit, 'BOX-MIX');
  const cont = ledger.detail('BOX-MIX-C');
  const hold = ledger.detail('BOX-MIX-H');
  assert.equal(cont.inspection, null);
  assert.equal(hold.inspection, null);
  const inherited = cont.decisions['LIST-G'];
  assert.equal(inherited.outcome, 'pass');
  assert.equal(inherited.reason, '清单核对记录 LIST-G');
  assert.equal(inherited.inherited, true);
  assert.equal(inherited.sourceParcel, 'BOX-MIX');
  assert.equal(hold.decisions['LIST-C'].inherited, true);
  assert.equal(cont.readiness.waiting, 'scan');
  // Customs does not re-adjudicate the unchanged declaration: one clean scan moves it straight to security.
  scan('BOX-MIX-C', 1210);
  assert.equal(ledger.detail('BOX-MIX-C').readiness.waiting, 'security');
  assert.equal(ledger.detail('BOX-MIX-C').decisions['LIST-G'].inherited, true);
});

test('reserved split protects the continuation slot, releases held load, and blocks dispatch until re-cleared', context => {
  const { box, scan, decide, inspect, submit, reserve, ledger } = fixture();
  context.after(() => ledger.close());
  readyMixedBox({ box, scan, decide, inspect, submit, reserve }, 'BOX-MIX', true);
  splitCommand(submit, 'BOX-MIX');
  const cont = ledger.detail('BOX-MIX-C');
  const hold = ledger.detail('BOX-MIX-H');
  assert.equal(cont.stage, 'retained');
  assert.equal(hold.stage, 'open');
  assert.equal(hold.allocation, null);
  const flight = () => ledger.flights().find(row => row.id === 'ZX-610');
  // Only the continuation piece's 1200 g remains guarded; the held 900 g controlled load is freed.
  assert.equal(flight().grams, 1200);
  assert.equal(flight().controlledGrams, 0);

  const big = demoData();
  big.items = [{ id: 'LIST-B', label: '占舱重货', units: 1, grams: 16801,
    regime: 'standard', handling: 'general' }];
  big.seal = 'SEAL-BIG';
  box('BOX-BIG', big);
  scan('BOX-BIG', 16801, { counts: [{ id: 'LIST-B', units: 1 }] });
  decide('BOX-BIG', 'LIST-B');
  inspect('BOX-BIG');
  refuses(() => reserve('BOX-BIG', 'ZX-610'), 'OVER_CAPACITY', { available: 16800, required: 16801 });

  // No new or old page can hand the continuation piece out before its own re-weigh and re-screening.
  refuses(() => submit('BOX-MIX-C', 'dispatch', {
    seal: 'SEAL-CONT', flight: 'ZX-610', receipt: 'RCPT-EARLY'
  }), 'NOT_RESERVED');

  // Releasing the guarded slot refunds it in full.
  submit('BOX-MIX-C', 'release', { reason: '货主改配' });
  assert.equal(flight().grams, 0);
  reserve('BOX-BIG', 'ZX-610');
  assert.equal(flight().grams, 16801);
});

test('continuation piece becomes ordinary cargo while the held piece stays under manual controlled rules', context => {
  const { box, scan, decide, inspect, submit, reserve, handOver, ledger } = fixture();
  context.after(() => ledger.close());
  readyMixedBox({ box, scan, decide, inspect, submit, reserve }, 'BOX-MIX', true);
  splitCommand(submit, 'BOX-MIX');
  scan('BOX-MIX-C', 1210);
  // General cargo after the controlled line left the piece: xray is sufficient.
  inspect('BOX-MIX-C', 'xray');
  const cont = ledger.detail('BOX-MIX-C');
  assert.equal(cont.stage, 'allocated');
  assert.equal(cont.allocation.grams, 1210);
  assert.equal(cont.allocation.seal, 'SEAL-CONT');
  handOver('BOX-MIX-C', 'RCPT-CONT');

  scan('BOX-MIX-H', 905);
  refuses(() => inspect('BOX-MIX-H', 'xray'), 'MANUAL_REQUIRED');
  inspect('BOX-MIX-H', 'manual');
  refuses(() => reserve('BOX-MIX-H', 'ZX-612'), 'OVER_CONTROLLED_CAPACITY');
  reserve('BOX-MIX-H', 'ZX-615');
  handOver('BOX-MIX-H', 'RCPT-HOLD', 'ZX-615');

  const receipt = ledger.receipt('RCPT-CONT');
  assert.deepEqual(receipt.source, {
    parcel: 'BOX-MIX', splitSeq: 7, splitSeal: 'SEAL-CONT'
  });
  assert.equal(receipt.scan.grams, 1210);
  assert.equal(receipt.scan.seal, 'SEAL-CONT');
  assert.equal(receipt.inspection.method, 'xray');
  assert.equal(receipt.lines[0].checked.sourceParcel, 'BOX-MIX');
  const held = ledger.receipt('RCPT-HOLD');
  assert.equal(held.flight, 'ZX-615');
  assert.equal(held.inspection.method, 'manual');
  assert.equal(held.source.parcel, 'BOX-MIX');
});

test('split lineage is traceable from both pieces and terminal boxes cannot split again', context => {
  const { box, scan, decide, inspect, submit, ledger } = fixture();
  context.after(() => ledger.close());
  readyMixedBox({ box, scan, decide, inspect, submit }, 'BOX-MIX', false);
  splitCommand(submit, 'BOX-MIX');
  const seq = ledger.detail('BOX-MIX-C').lineage.seq;
  const history = ledger.history('BOX-MIX-C');
  assert.equal(history.events[0].action, 'split');
  assert.equal(history.events[0].split, true);
  const fact = ledger.historyFact('BOX-MIX-C', seq);
  assert.equal(fact.evidence.sourceParcel, 'BOX-MIX');
  assert.equal(fact.evidence.pieceParcel, 'BOX-MIX-C');
  assert.equal(fact.evidence.pieceSeal, 'SEAL-CONT');
  assert.deepEqual(fact.evidence.inheritedLines, [
    { id: 'LIST-G', outcome: 'pass', reason: '清单核对记录 LIST-G' }
  ]);
  const heldFact = ledger.historyFact('BOX-MIX-H', seq);
  assert.equal(heldFact.evidence.pieceParcel, 'BOX-MIX-H');
  refuses(() => splitCommand(submit, 'BOX-MIX'), 'PARCEL_LOCKED', { stage: 'split' });

  const single = demoData();
  single.items = [single.items[0]];
  single.seal = 'SEAL-ONE';
  box('BOX-ONE', single);
  scan('BOX-ONE', 1200, { counts: [{ id: 'LIST-1', units: 2 }] });
  decide('BOX-ONE', 'LIST-1');
  inspect('BOX-ONE');
  refuses(() => submit('BOX-ONE', 'split', {
    sealContinue: 'SEAL-A', sealHold: 'SEAL-B',
    lines: [{ id: 'LIST-1', destination: 'continue' }], reason: '单件无法拆'
  }), 'SPLIT_REQUIRES_LINES');
});
