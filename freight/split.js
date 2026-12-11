import { code, object, text, choice, conflict, requireFact, requireSplittable } from './terms.js';
import { declarationSummary } from './declarations.js';
import { requireCleared } from './checkpoint.js';

const destinations = ['continue', 'hold'];

function pieceId(source, destination, taken) {
  const suffix = destination === 'continue' ? 'C' : 'H';
  const id = source + '-' + suffix;
  requireFact(id.length <= 28 && /^[A-Z][A-Z0-9-]{1,27}$/.test(id),
    'INVALID_CODE', '拆出件号超出货箱编码规则', { id });
  conflict(!taken.has(id), 'SPLIT_ID_TAKEN', '拆出件号已被占用', { id });
  return id;
}

export function declaredMass(items) {
  return items.reduce((sum, row) => sum + row.units * row.grams, 0);
}

export function splitParcel(source, input, occupiedIds, activeSeals, requestId) {
  requireSplittable(source);
  requireFact(source.items.length >= 2, 'SPLIT_REQUIRES_LINES', '现场拆封至少需要两份清单');
  requireCleared(source);
  object(input, '现场拆封分运', ['sealContinue', 'sealHold', 'lines', 'reason']);
  const sealContinue = code(input.sealContinue, '续运件新封签');
  const sealHold = code(input.sealHold, '留仓件新封签');
  const seals = new Set([sealContinue, sealHold]);
  conflict(seals.size === 2, 'SPLIT_SEAL_DUPLICATE', '两件实物的新封签不能重号');
  for (const seal of seals) {
    conflict(seal !== source.seal, 'SPLIT_SEAL_REUSED', '不得沿用已拆开的原封签', { seal });
    conflict(!activeSeals.has(seal), 'SEAL_IN_USE', '新封签已被其他在仓货箱使用', { seal });
  }
  text(input.reason, '拆封依据');
  requireFact(Array.isArray(input.lines) && input.lines.length === source.items.length,
    'SPLIT_LINE_COUNT', '每份清单都必须指定拆封去向');

  const taken = new Set(occupiedIds);
  const routing = new Map();
  for (const entry of input.lines) {
    object(entry, '拆封清单去向', ['id', 'destination']);
    const id = code(entry.id, '拆封清单号');
    const destination = choice(entry.destination, '拆封去向', destinations);
    const item = source.items.find(row => row.id === id);
    requireFact(item && !routing.has(id), 'UNKNOWN_OR_DUPLICATE_SPLIT_LINE',
      '拆封清单必须唯一映射到当前申报', { id });
    routing.set(id, destination);
  }
  const grouped = { continue: [], hold: [] };
  for (const item of source.items) grouped[routing.get(item.id)].push(item);
  requireFact(grouped.continue.length >= 1 && grouped.hold.length >= 1,
    'SPLIT_BOTH_PIECES', '续运件与留仓件都必须至少包含一份清单');

  // 品名、件数与申报克重之和必须同拆前原箱严格守恒。
  const splitItems = [...grouped.continue, ...grouped.hold];
  conflict(splitItems.length === source.items.length, 'SPLIT_CONSERVATION',
    '拆封前后清单品名、件数与申报克重之和必须守恒');
  for (const item of source.items) {
    const after = splitItems.find(row => row.id === item.id);
    conflict(after && after.label === item.label && after.units === item.units
      && after.grams === item.grams && after.regime === item.regime
      && after.handling === item.handling, 'SPLIT_CONSERVATION',
      '拆封不得改动清单本身的申报内容', { id: item.id });
  }
  conflict(declaredMass(splitItems) === declaredMass(source.items), 'SPLIT_CONSERVATION',
    '拆封前后申报总克重必须守恒');

  const inheritedDecision = item => ({
    ...source.decisions[item.id],
    inherited: true,
    sourceParcel: source.id
  });

  const lineage = destination => ({
    source: source.id,
    seal: destination === 'continue' ? sealContinue : sealHold,
    request: requestId,
    seq: 0
  });

  const buildPiece = (destination, items, seal) => {
    const id = pieceId(source.id, destination, taken);
    taken.add(id);
    return {
      id,
      revision: 1,
      stage: 'open',
      seal,
      items,
      scan: null,
      decisions: Object.fromEntries(items.map(item => [item.id, inheritedDecision(item)])),
      inspection: null,
      allocation: null,
      dispatch: null,
      lineage: lineage(destination),
      splitReason: text(input.reason, '拆封依据')
    };
  };

  const hold = buildPiece('hold', grouped.hold, sealHold);
  const continuePiece = buildPiece('continue', grouped.continue, sealContinue);

  // 原箱预留的舱位只按续运件的申报重量继续保留；留仓件载重与不再涉及的受限额度当场释放。
  if (source.stage === 'allocated' || source.stage === 'retained') {
    const handling = declarationSummary(continuePiece).handling;
    continuePiece.stage = 'retained';
    continuePiece.allocation = {
      flight: source.allocation.flight,
      grams: declaredMass(continuePiece.items),
      handling,
      revision: 1,
      seal: sealContinue,
      guarded: true
    };
  }

  const closed = {
    ...source,
    stage: 'split',
    splitInto: [continuePiece.id, hold.id],
    splitReason: text(input.reason, '拆封依据')
  };
  return { source: closed, pieces: [continuePiece, hold] };
}
