import { actionForm, facts, field, node } from '../components.js';

export function render(parcel, context) {
  const panel = node('div');
  panel.append(node('h3', '现场拆封分运'));
  if (parcel.lineage) {
    panel.append(node('p',
      '本件由 ' + parcel.lineage.source + ' 拆封而来 · 新封签 ' + parcel.lineage.seal, 'meta'));
    panel.append(facts(parcel.items.map(item => {
      const decision = parcel.decisions[item.id];
      return item.id + ' · ' + item.label + ' · 继承查验 '
        + (decision?.outcome === 'pass' ? '通过' : decision?.outcome === 'hold' ? '待复查' : '未裁决');
    })));
    panel.append(node('p', '拆出件不能再次拆封；如需复秤或安检请使用对应工位。', 'note'));
    return panel;
  }
  if (parcel.stage === 'split') {
    panel.append(node('p', '原外箱已拆封，分运件：' + parcel.splitInto.join('、'), 'meta'));
    return panel;
  }
  panel.append(facts(parcel.items.map(item =>
    item.id + ' · ' + item.label + ' · ' + item.units + ' 件 · 单件 ' + item.grams + ' g · '
      + (item.handling === 'controlled' ? '受限货' : '普通货'))));
  if (parcel.stage !== 'open' && parcel.stage !== 'allocated') {
    panel.append(node('p', '当前状态不能办理拆封分运。', 'note'));
    return panel;
  }
  if (!parcel.readiness.ready) {
    panel.append(node('p', '须全部清单查验通过且整箱安检通过后，才能现场拆封。', 'note'));
    return panel;
  }
  const lines = parcel.items.map(item => field({
    name: 'destination-' + item.id,
    label: item.id + ' 拆封去向',
    options: [['continue', '续运件（赶原航班）'], ['hold', '留仓暂扣件']],
    initial: item.handling === 'controlled' ? 'hold' : 'continue'
  }));
  panel.append(actionForm('办理拆封分运', [
    { name: 'sealContinue', label: '续运件新封签' },
    { name: 'sealHold', label: '留仓件新封签' },
    ...lines,
    { name: 'reason', label: '拆封依据' }
  ], form => context.submit('split', {
    sealContinue: form.sealContinue,
    sealHold: form.sealHold,
    reason: form.reason,
    lines: parcel.items.map(item => ({
      id: item.id,
      destination: form['destination-' + item.id]
    }))
  })));
  return panel;
}
