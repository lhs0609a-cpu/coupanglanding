// 원본 옵션 해석(source-option-raw.ts) 검증 — node scripts/test-source-option-raw.mjs
// 노드 24 의 타입 제거로 .ts 를 그대로 읽는다(테스트 러너 없음).
import assert from 'node:assert/strict';
import { parseOptionRaw, resolveSourceOptions, labeledDetailWeight, mergeWeightHints } from '../src/lib/megaload/services/source-option-raw.ts';

let n = 0;
const t = (name, fn) => { fn(); n++; console.log('ok  ' + name); };

t('수집기가 읽은 조합형이 있으면 그대로 쓴다', () => {
  const r = resolveSourceOptions({ options: [{ optionName: '1kg', price: 0, stock: 5, soldOut: false }], optionRaw: { optionStandards: [{ optionName1: '9kg' }] } });
  assert.equal(r.origin, 'options'); assert.equal(r.options.length, 1); assert.equal(r.options[0].optionName, '1kg');
});
t('원본의 조합형(다른 자리) — 이름·추가금·재고', () => {
  const r = resolveSourceOptions({ options: [], optionRaw: { productOption: { optionCombinations: [
    { optionName1: '1kg', price: 0, stockQuantity: 10 }, { optionName1: '3kg', price: 12000, stockQuantity: 0 }, { optionName1: '5kg', optionName2: '선물포장', price: '21000', stockQuantity: 3, usable: true },
  ] } } });
  assert.equal(r.origin, 'raw-priced');
  assert.deepEqual(r.options.map((o) => [o.optionName, o.price, o.soldOut]), [['1kg', 0, false], ['3kg', 12000, true], ['5kg / 선물포장', 21000, false]]);
});
t('같은 목록이 두 자리에 실려 와도 한 번만', () => {
  const list = [{ optionName1: '1kg', price: 0, stockQuantity: 1 }, { optionName1: '2kg', price: 5000, stockQuantity: 1 }];
  assert.equal(parseOptionRaw({ optionCombinations: list, productOption: { optionCombinations: list } }).options.length, 2);
});
t('같은 이름인데 추가금이 다르면 가격을 믿지 않는다(이름만 단서)', () => {
  const r = parseOptionRaw({ a: [{ optionName1: '1kg', price: 0 }], b: [{ optionName1: '1kg', price: 3000 }] });
  assert.equal(r.options.length, 0); assert.deepEqual(r.hintNames, ['1kg']);
});
t('추가금이 없는 표준형은 이름만 단서 — 가격을 0원으로 지어내지 않는다', () => {
  const r = resolveSourceOptions({ optionRaw: { optionStandards: [{ optionName1: '1kg', stockQuantity: 3 }, { optionName1: '3kg', stockQuantity: 3 }, { optionName1: '5kg', usable: false }] } });
  assert.equal(r.origin, 'raw-names'); assert.equal(r.options.length, 0); assert.deepEqual(r.hintNames, ['1kg', '3kg']);
});
t('이름만 있는 항목(단독형·버튼형) — 그룹명 목록은 값이 아니다', () => {
  const r = resolveSourceOptions({ optionRaw: {
    options: [{ id: 1, groupName: '중량', optionType: 'COMBINATION' }],
    simpleOptions: [{ groupName: '중량', name: '500g' }, { groupName: '중량', name: '1kg' }],
  } });
  assert.equal(r.origin, 'raw-names'); assert.deepEqual(r.hintNames, ['500g', '1kg']);
});
t('추가상품은 옵션이 아니다', () => {
  const r = resolveSourceOptions({ optionsComplete: true, optionRaw: { supplementProducts: [{ groupName: '추가', name: '메밀현미칩 1개', price: 1500, stockQuantity: 9 }], supplementProductUsable: true } });
  assert.equal(r.origin, 'none'); assert.equal(r.unresolved, false);
});
t('직접입력형은 값이 아니다', () => {
  assert.deepEqual(parseOptionRaw({ options: [{ optionType: 'CUSTOM', name: '각인 문구' }] }).hintNames, []);
});
t('옵션이 있다는데 못 읽음 / 잘린 원본 → unresolved', () => {
  assert.equal(resolveSourceOptions({ options: [], optionsComplete: false, optionRaw: { optionUsable: true } }).unresolved, true);
  assert.equal(resolveSourceOptions({ options: [], optionRaw: { optionCombinations: { truncated: true, length: 99999, head: '[{' } } }).unresolved, true);
  assert.equal(resolveSourceOptions({ options: [], optionRaw: null }).unresolved, false);
  assert.equal(resolveSourceOptions(null).origin, 'none');
});

t('상세 본문 — 표기 항목의 단일 중량만', () => {
  assert.equal(labeledDetailWeight('WFMD1D2상품명 : 성주 참외 5KG 혼합랜덤 본 제품을 구매하시면 원활한 배송을 위해'), '5KG');
  assert.equal(labeledDetailWeight('상품 정보원산지: 제주특별자치도규격: 애플망고 특대 1kg(2-3과)보관방법: 상세 이미지 참조'), '1kg');
  assert.equal(labeledDetailWeight('본 상품명 : (단)경남산청 지리산 건고사리 50gx4봉반품지 : (59020) 전남'), '50gx4봉');
  assert.equal(labeledDetailWeight('내용량: 500g, 2개'), '500g,2개');
});
t('상세 본문 — 표기 항목 밖의 숫자는 읽지 않는다', () => {
  assert.equal(labeledDetailWeight('하루 30g 씩 드세요. 4kg 이상 무료배송'), null);
  assert.equal(labeledDetailWeight('중국산 참깨 호북산 최상품 생참깨 깨 참기름 4kg '), null);
  assert.equal(labeledDetailWeight(''), null); assert.equal(labeledDetailWeight(undefined), null);
});
t('상세 본문 — 값이 여러 가지면 확정 불가', () => {
  assert.equal(labeledDetailWeight('내용량: 500g / 1kg / 2kg'), null);
  assert.equal(labeledDetailWeight('상품명 : 참깨 1kg\n규격: 500g'), null);
  assert.equal(labeledDetailWeight('상품명 : 참깨 1kg\n내용량: 1000g'), '1000g');
  assert.equal(labeledDetailWeight('상품명 : 통깨 500g 2개\n내용량: 500g'), null);   // 묶음 표기가 갈린다
});
t('고시·본문 중량 합치기 — 다르면 확정 불가', () => {
  assert.equal(mergeWeightHints(null, '1kg'), '1kg');
  assert.equal(mergeWeightHints('500g', null), '500g');
  assert.equal(mergeWeightHints('500g', '1kg'), null);
  assert.equal(mergeWeightHints('1kg', '1000g'), '1000g');
  assert.equal(mergeWeightHints('50g', '50gx4봉'), '50gx4봉');
});
console.log('\n' + n + ' passed');
