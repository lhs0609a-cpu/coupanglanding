// ============================================================
// 원본(네이버) 옵션 해석 — detail.optionRaw / detail.detailText 를 등록 경로가 쓰는 모양으로
//
// 수집기는 조합형(optionCombinations)만 detail.options 로 읽고, 나머지 유형은 원본 그대로
// detail.optionRaw 에 싣는다(v0.6.17). 여기서 그 원본을 읽어 등록 경로에 넘긴다.
//
// ⚠️ 정확성 원칙(다른 옵션 모듈과 같다): 확정된 것만 쓴다.
//   - 이름과 **추가금이 함께** 읽힌 옵션만 '옵션별 등록'(가격 계산)에 쓴다.
//   - 이름만 읽힌 옵션은 **단서**로만 쓴다 — 전부 같은 중량을 말할 때만 채워지고,
//     1kg/3kg/5kg 처럼 갈리면 사람에게 묻는다(어느 것이 판매가의 기준인지 모른다).
//   - 추가상품(supplement)은 이 상품의 옵션이 아니다 — 읽지 않는다.
//
// 이 파일은 다른 모듈을 import 하지 않는다(노드에서 바로 검증하기 위해).
// ============================================================

export interface SourceOption { optionName: string; price: number; stock: number; soldOut: boolean }

export interface SourceOptions {
  /** 이름·추가금이 확정된 옵션 — 옵션별 등록(planVariants)에 쓴다 */
  options: SourceOption[];
  /** 추가금을 모르는 옵션명 — 중량·개수 단서로만 쓴다 */
  hintNames: string[];
  /** options: 수집기가 읽은 조합형 / raw-priced: 원본에서 가격까지 / raw-names: 원본에서 이름만 / none */
  origin: 'options' | 'raw-priced' | 'raw-names' | 'none';
  /** 원본엔 옵션이 있다는데 하나도 읽지 못했다 — 상품명만으로 정한 값은 기본가 옵션과 다를 수 있다 */
  unresolved: boolean;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');
const num = (v: unknown): number | null => {
  if (typeof v === 'number' && isFinite(v)) return v;
  if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim())) return parseFloat(v);
  return null;
};

/** 이름만 있는 옵션 항목에서 이름으로 볼 필드(앞에서부터) */
const NAME_KEYS = ['optionName', 'name', 'optionValueName', 'valueName', 'optionValue', 'value', 'label', 'productName'];

interface Found { priced: SourceOption[][]; unpriced: string[][]; names: string[][]; truncated: boolean }

function readArray(arr: unknown[], out: Found): void {
  const items = arr.filter(isObj);
  if (items.length === 0 || items.length !== arr.length) return;
  // ① 조합형·표준형: optionName1(~4) 을 가진 항목
  if (items.every((x) => str(x.optionName1))) {
    const rows = items.map((x) => {
      const optionName = [x.optionName1, x.optionName2, x.optionName3, x.optionName4].map(str).filter(Boolean).join(' / ');
      const hasStock = num(x.stockQuantity) != null;
      const stock = num(x.stockQuantity) ?? 0;
      return {
        optionName, price: num(x.price), stock,
        soldOut: x.usable === false || (hasStock && !(stock > 0)),
      };
    });
    if (rows.every((r) => r.price != null)) out.priced.push(rows.map((r) => ({ ...r, price: r.price as number })));
    else out.unpriced.push(rows.filter((r) => !r.soldOut).map((r) => r.optionName));
    return;
  }
  // ② 그 밖: 이름 필드만 있는 항목(단독형·버튼형 등) — 직접입력형(CUSTOM)은 값이 아니다
  const names: string[] = [];
  for (const x of items) {
    if (/custom/i.test(str(x.optionType))) continue;
    if (x.usable === false) continue;
    const key = NAME_KEYS.find((k) => typeof x[k] === 'string' && (x[k] as string).trim());
    if (!key) continue;
    const n = (x[key] as string).trim();
    if (n.length <= 100) names.push(n);
  }
  if (names.length > 0) out.names.push(names);
}

function walk(node: unknown, key: string, depth: number, out: Found): void {
  if (node == null || depth > 6) return;
  if (/supplement/i.test(key)) return;                    // 추가상품 — 이 상품의 옵션이 아니다
  if (Array.isArray(node)) {
    readArray(node, out);
    for (const el of node) if (isObj(el)) for (const k of Object.keys(el)) if (Array.isArray(el[k]) || isObj(el[k])) walk(el[k], k, depth + 1, out);
    return;
  }
  if (!isObj(node)) return;
  if (node.truncated === true && typeof node.head === 'string') { out.truncated = true; return; }   // 수집기가 자른 값
  for (const k of Object.keys(node)) walk(node[k], k, depth + 1, out);
}

const uniq = (a: string[]): string[] => [...new Set(a)];

/** optionRaw 만 해석한다(수집기의 options 는 보지 않는다). */
export function parseOptionRaw(optionRaw: unknown): { options: SourceOption[]; hintNames: string[]; truncated: boolean } {
  const out: Found = { priced: [], unpriced: [], names: [], truncated: false };
  if (isObj(optionRaw)) for (const k of Object.keys(optionRaw)) walk(optionRaw[k], k, 0, out);

  // 가격까지 읽힌 목록: 같은 내용이 두 자리에 실려 오기도 한다 — 합치되, 같은 이름의 추가금이 다르면 믿지 않는다.
  const byName = new Map<string, SourceOption>();
  let conflict = false;
  for (const list of out.priced) for (const o of list) {
    const prev = byName.get(o.optionName);
    if (!prev) byName.set(o.optionName, o);
    else if (prev.price !== o.price) conflict = true;
  }
  const pricedNames = [...byName.keys()];
  if (byName.size > 0 && !conflict) return { options: [...byName.values()], hintNames: [], truncated: out.truncated };

  // 이름만: 조합·표준형(가격 없음)이 있으면 그것, 없으면 일반 이름 목록 중 가장 긴 것 하나.
  //   여러 목록을 섞으면 그룹명·다른 묶음이 끼어든다 — 섞지 않는다.
  const lists = [...(conflict ? [pricedNames] : []), ...out.unpriced, ...out.names].map(uniq).filter((l) => l.length > 0);
  const best = lists.sort((a, b) => b.length - a.length)[0] || [];
  return { options: [], hintNames: best, truncated: out.truncated };
}

/** 수집된 detail(options + optionRaw + optionsComplete) → 등록 경로가 쓸 옵션. */
export function resolveSourceOptions(detail: { options?: unknown; optionRaw?: unknown; optionsComplete?: unknown } | null | undefined): SourceOptions {
  const collected = (Array.isArray(detail?.options) ? detail!.options : [])
    .filter((o): o is Obj => isObj(o) && !!str(o.optionName))
    .map((o) => ({ optionName: str(o.optionName), price: num(o.price) ?? 0, stock: num(o.stock) ?? 0, soldOut: o.soldOut === true }));
  if (collected.length > 0) return { options: collected, hintNames: [], origin: 'options', unresolved: false };

  const raw = parseOptionRaw(detail?.optionRaw);
  if (raw.options.length > 0) return { options: raw.options, hintNames: [], origin: 'raw-priced', unresolved: false };
  if (raw.hintNames.length > 0) return { options: [], hintNames: raw.hintNames, origin: 'raw-names', unresolved: false };
  return { options: [], hintNames: [], origin: 'none', unresolved: detail?.optionsComplete === false || raw.truncated };
}

// ── 상세 본문에서 중량 ────────────────────────────────────────────────────
// 본문은 광고 문구라 숫자가 아무 데나 나온다("하루 30g", "4kg 까지 무료배송"). 그래서
// **표기 항목이 붙은 자리**("내용량: 500g", "상품명 : 참외 5KG")만 읽고, 그 값이 하나일 때만 쓴다.
const LABEL_RE = /(?:내용량|총\s*중량|순\s*중량|중량|용량|규격|상품명|제품명|품명)\s*[:：]\s*/g;
const NEXT_LABEL_RE = /(?:원산지|보관\s*방법|소비\s*기한|유통\s*기한|제조|생산자|반품지|교환지|배송|본\s*제품|본\s*상품|주문|문의)/;
const W_RE = /(\d+(?:[.,]\d+)?)\s*(kg|킬로그램|키로|g|그램|ml|㎖|l|ℓ|리터)(?![a-wyz])(\s*\)?\s*[x×*]\s*\d+\s*(?:개입|개|봉지|봉|팩|병|입|박스|포|캔|통)?|\s*[,/]?\s*\d+\s*(?:개입|개|봉지|봉|팩|병|입|박스|포|캔|통))?/gi;

function baseAmount(n: string, u: string): string {
  const v = parseFloat(n.replace(',', '.'));
  const lu = u.toLowerCase();
  if (/^(kg|킬로그램|키로)$/.test(lu)) return Math.round(v * 1000) + 'g';
  if (/^(g|그램)$/.test(lu)) return Math.round(v) + 'g';
  if (/^(l|ℓ|리터)$/.test(lu)) return Math.round(v * 1000) + 'ml';
  return Math.round(v) + 'ml';
}

/**
 * 상세 본문의 표기 항목에서 **단 하나로 확정되는** 중량/용량 표기(묶음 표기 "50gx4봉" 포함).
 * 항목이 없거나, 값이 여러 가지면 null.
 */
export function labeledDetailWeight(detailText: unknown): string | null {
  const text = typeof detailText === 'string' ? detailText : '';
  if (!text) return null;
  const found = new Map<string, string>();      // 정규화(중량|묶음) → 원문 표기
  for (const m of text.matchAll(LABEL_RE)) {
    let seg = text.slice(m.index! + m[0].length, m.index! + m[0].length + 60);
    seg = seg.split('\n')[0];
    const cut = seg.search(NEXT_LABEL_RE);
    if (cut >= 0) seg = seg.slice(0, cut);
    for (const w of seg.matchAll(W_RE)) {
      if (!(parseFloat(w[1].replace(',', '.')) > 0)) continue;
      const pack = (w[3] || '').replace(/\s+/g, '');
      found.set(baseAmount(w[1], w[2]) + '|' + (pack.match(/\d+/)?.[0] || '1'), (w[1] + w[2] + pack).trim());
    }
  }
  return found.size === 1 ? [...found.values()][0] : null;
}

/** 고시 중량과 본문 표기 중량을 합친다 — 둘 다 있는데 다르면 확정 불가(null). */
export function mergeWeightHints(noticeWeight: string | null, detailWeight: string | null): string | null {
  if (!noticeWeight) return detailWeight;
  if (!detailWeight) return noticeWeight;
  const amt = (s: string) => { const m = s.match(/(\d+(?:[.,]\d+)?)\s*(kg|킬로그램|키로|g|그램|ml|㎖|l|ℓ|리터)/i); return m ? baseAmount(m[1], m[2]) : s; };
  if (amt(noticeWeight) !== amt(detailWeight)) return null;
  // 같은 중량이면 묶음 표기가 붙은 쪽(정보가 더 많은 쪽)을 쓴다
  return detailWeight.length > noticeWeight.length ? detailWeight : noticeWeight;
}
