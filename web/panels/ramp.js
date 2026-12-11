import { actionForm, facts, node, reason } from '../components.js';

export function receiptView(receipt) {
  const panel = node('div');
  const provenance = receipt.source ? [
    '拆封来源箱 ' + receipt.source.parcel + ' · 拆封操作序号 ' + receipt.source.splitSeq,
    '拆封时新封签 ' + receipt.source.splitSeal + ' · 复秤 ' + receipt.scan.grams
      + ' g · 复检 ' + receipt.inspection.method
  ] : [];
  panel.append(node('h3', '已冻结的承运回执'),
    facts([
      '回执 ' + receipt.receipt,
      '航班 ' + receipt.flight + ' · 封签 ' + receipt.seal,
      '申报第 ' + receipt.revision + ' 版 · ' + receipt.grams + ' g',
      '交接时点 ' + receipt.occurredAt,
      ...provenance,
      ...receipt.lines.map(line => line.id + ' · ' + line.label + ' · ' + line.units + ' 件 · ' + line.checked.reason
        + (line.checked.inherited ? '（继承自 ' + line.checked.sourceParcel + '）' : '')),
      '安检依据 ' + receipt.inspection.reason
    ]));
  return panel;
}

export async function render(parcel, context) {
  if (parcel.dispatch) return receiptView(await context.request('/api/receipts/' + parcel.dispatch.receipt));
  const panel = node('div');
  panel.append(node('h3', '航班额度与装载'));
  if (parcel.stage === 'retained' && parcel.allocation) {
    panel.append(node('p',
      '舱位保护中 · ' + parcel.allocation.flight + ' · 预留 ' + parcel.allocation.grams + ' g', 'meta'));
    panel.append(node('p', '完成新封签复秤实扫并重新通过安检前不能交接；舱位不会被同航班其他货箱占用。', 'note'));
    panel.append(actionForm('解除预留', [reason('解除依据')], form => context.submit('release', form)));
    return panel;
  }
  if (parcel.allocation) {
    const { seal, flight } = parcel.allocation;
    panel.append(node('p', '已预留 ' + flight + ' · ' + parcel.allocation.grams + ' g'));
    panel.append(actionForm('确认交接', [
      { name: 'seal', label: '交接封签', initial: seal },
      { name: 'receipt', label: '承运回执编码' }
    ], form => context.submit('dispatch', { ...form, flight })));
    panel.append(actionForm('解除预留', [reason('解除依据')], form => context.submit('release', form)));
    return panel;
  }
  const flights = await context.request('/api/flights');
  panel.append(facts(flights.map(flight => flight.id + ' · ' + flight.gate
    + ' · 剩余 ' + (flight.allowance - flight.grams) + ' g · 受限额度 '
    + (flight.controlledAllowance - flight.controlledGrams) + ' g')));
  if (!parcel.readiness.ready) {
    panel.append(node('p', '等待全部清单查验和整箱安检通过。', 'note'));
    return panel;
  }
  panel.append(actionForm('预留航班', [{
    name: 'flight', label: '装载航班',
    options: flights.map(flight => [flight.id, flight.id + ' · ' + flight.gate]), initial: flights[0].id
  }], form => context.submit('allocate', form)));
  return panel;
}
