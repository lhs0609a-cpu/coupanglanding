// 올인원 검수 화면의 구매옵션 미리보기 — 계산부. 라우트는 인증·DB 조회만 맡는다.
//   등록 경로(preflight-builder)와 같은 extractOptionsEnhanced 를 써서 미리보기≠실제 를 막는다.
//
// ⚠️ 정확성이 최우선이다 — 틀린 중량·개수는 곧 잘못 들어온 주문이다.
//    상품명에 없는 필수옵션은 원본(네이버)에서 보충하되, 답이 **하나로 확정될 때만** 채운다.
//    출처가 여러 값을 말하거나 서로 다르면 채우지 않고 사람에게 묻는다(needsInput).
import { extractOptionsEnhanced } from './option-extractor';

export interface OptionPreviewResult {
  uid: string;
  /** 실제 등록될 구매옵션 (카테고리 스키마 기반) */
  buyOptions: { name: string; value: string; unit?: string }[];
  confidence: number;
  warnings: string[];
  /** 다변량(택1) 상품이라 단일 확정 불가 — 사용자 선택 필요 */
  ambiguous?: boolean;
  optionCandidates?: { name: string; candidates: string[] }[];
  /** 상품명에서 못 뽑아 억지 기본값이 들어간 필수옵션명 — 사용자가 직접 입력해야 함(억지값 등록 방지) */
  needsInput?: string[];
  /**
   * 상품명엔 없었지만 **원본 네이버 기본옵션명**(예: "참깨1kg")에서 찾아 채운 옵션명.
   * 서버 등록 경로는 상품명만 다시 보므로, 클라이언트가 이 값들을 반드시 override 로 보내야 한다.
   */
  sourceFilled?: string[];
}

/** 원본 상품에서 뽑은 보충 단서 */
export interface SourceHint {
  /** 기본가 옵션명들(추가금 0원·품절 아님) */
  baseOpts: string[];
  /** 상품정보고시에 **단 하나로** 적힌 중량/용량 표기(여러 개면 null) */
  noticeWeight: string | null;
}

/**
 * 원본 상품의 **기본가 옵션명들** — 판매가가 기준으로 삼는 옵션(추가금 0원, 품절 아님).
 * 여러 개면 전부 돌려주고, 호출부는 **모두 같은 값을 줄 때만** 채운다.
 */
export function baseOptionNames(opts: unknown): string[] {
  if (!Array.isArray(opts)) return [];
  const list = opts as { optionName?: string; price?: number; soldOut?: boolean }[];
  return list
    .filter((o) => o && typeof o.optionName === 'string' && o.optionName.trim() && !o.soldOut && !o.price)
    .map((o) => o.optionName!.trim());
}

const WEIGHT_RE = /(\d+(?:[.,]\d+)?)\s*(kg|킬로그램|키로|g|그램|ml|㎖|l|ℓ|리터)(?![a-z])/gi;
function toBase(n: string, u: string): string {
  const v = parseFloat(n.replace(',', '.'));
  const lu = u.toLowerCase();
  if (/^(kg|킬로그램|키로)$/.test(lu)) return `${Math.round(v * 1000)}g`;
  if (/^(g|그램)$/.test(lu)) return `${Math.round(v)}g`;
  if (/^(l|ℓ|리터)$/.test(lu)) return `${Math.round(v * 1000)}ml`;
  return `${Math.round(v)}ml`;
}

/**
 * 상품정보고시에서 **단 하나로 확정되는** 중량/용량 표기. 여러 개(500g, 1kg, 2kg…)면 null.
 * 고시는 판매자가 법적으로 적는 값이라 믿을 만하지만, 크기를 나열한 상품은 어느 게
 * 기본가인지 알 수 없다 — 그걸 추측하면 오배송이 된다(실측: 미기재 63건 중 다수가 나열형).
 */
export function singleNoticeWeight(notice: unknown): string | null {
  const texts: string[] = [];
  const walk = (o: unknown) => {
    if (o == null) return;
    if (typeof o === 'string') texts.push(o);
    else if (typeof o === 'object') Object.values(o as Record<string, unknown>).forEach(walk);
  };
  walk(notice);
  const found = new Map<string, string>();   // 정규화값 → 원문 표기
  for (const t of texts) for (const m of t.matchAll(WEIGHT_RE)) {
    if (!(parseFloat(m[1].replace(',', '.')) > 0)) continue;
    found.set(toBase(m[1], m[2]), `${m[1]}${m[2]}`);
  }
  return found.size === 1 ? [...found.values()][0] : null;
}

/**
 * 순수 "수량/개수(총 판매 개수)" 옵션인지 — 원본명에 개수 표기가 없으면 1개로 봐도 안전한 항목.
 *   사용자 규칙: "갯수가 원본명에 없으면 1개인 거야" → 이런 옵션은 등록차단(needsInput)에서 제외.
 *   ⚠️ '개당 중량/개당 용량'(농산물·식품에서 쿠팡윙이 실제 값을 요구) 은 제외 대상이 아니다 —
 *      이름에 '수량/개수'가 없으므로 아래 정규식에 걸리지 않아 그대로 차단 유지된다.
 */
function isCountLikeOption(name: string): boolean {
  return /수량|개수|갯수|입수/.test(name) && !/중량|용량|무게|부피/.test(name);
}

/**
 * 추출기 경고에서 "억지 기본값/추출실패" 필수옵션명을 뽑아낸다.
 * 예: `'개당 용량' → 기본값 "1ml" 사용`, `필수 옵션 '개당 중량' 값을 추출할 수 없습니다`,
 *     `택1 필수 옵션 '개당 용량/개당 중량' 중 하나도 추출할 수 없습니다`.
 * 단, 순수 수량/개수 옵션은 기본값 1개로 등록해도 되므로 차단 목록에서 뺀다.
 */
function placeholderOptionNames(warnings: string[]): string[] {
  const names = new Set<string>();
  for (const w of warnings) {
    if (!/기본값|추출할 수 없/.test(w)) continue;
    // 택1(choose1) 그룹 경고 — `택1 필수 옵션 '개당 용량/개당 중량' 중 하나도 …` 는 건너뛴다.
    //   ① 택1은 이름 그대로 "하나만" 채우면 되는데 '/' 로 쪼개 둘 다 차단하면 해소 불가.
    //   ② 실제 값이 들어간 옵션은 바로 뒤 `'개당 용량' → 기본값 "1ml" 사용` 경고가 이미 잡는다.
    if (/^택1 필수 옵션/.test(w)) continue;
    for (const m of w.matchAll(/'([^']+)'/g)) {
      for (const nm of m[1].split('/')) {
        const t = nm.trim();
        if (t && !isCountLikeOption(t)) names.add(t);
      }
    }
  }
  return [...names];
}

export interface OptionPreviewInput {
  uid: string;
  categoryCode: string;
  /** 옵션 추출의 1차 소스 — 원본(소싱) 상품명이 스펙이 가장 풍부하다 */
  productName: string;
  /** AI 노출명(폴백 소스) */
  displayName?: string;
  /** 네이버 원본 상품번호 — 소싱 원본의 옵션명을 찾아 상품명에 없는 스펙을 보충한다 */
  sourceId?: string;
  brand?: string;
  tags?: string[];
  categoryPath?: string;
}

/** 개수 표기(2 이상이면 검산 대상). 단위 앞 숫자만 본다 — g/kg 같은 중량 숫자는 제외된다. */
const COUNT_RE = /(\d+)\s*(?:마리|봉지|봉|팩|개입|개|입|구|포|병|캔|장|매|통|박스|box|세트|set|ea|EA|p|P)(?![a-zA-Z가-힣])/g;

type Extracted = Awaited<ReturnType<typeof extractOptionsEnhanced>>;
const optValue = (x: Extracted, nm: string): string | null => {
  const o = x.buyOptions.find((b) => b.name === nm);
  return o ? `${o.value}${o.unit || ''}` : null;
};
const optSig = (x: Extracted) =>
  JSON.stringify(x.buyOptions.map((b) => [b.name, `${b.value}${b.unit || ''}`]).sort());

export async function buildOptionPreview(p: OptionPreviewInput, hint?: SourceHint): Promise<OptionPreviewResult> {
  if (!p.categoryCode) {
    return { uid: p.uid, buyOptions: [], confidence: 0, warnings: ['카테고리 코드 없음'] };
  }
  try {
    const name = (p.productName || p.displayName || '').trim();
    const run = (productName: string) => extractOptionsEnhanced({
      productName,
      displayName: p.displayName && p.displayName !== name ? p.displayName : undefined,
      categoryCode: String(p.categoryCode),
      brand: p.brand,
      tags: p.tags,
      categoryPath: p.categoryPath,
    });
    let ext = await run(name);
    let needsInput = placeholderOptionNames(ext.warnings);
    let sourceFilled: string[] | undefined;

    if (needsInput.length > 0 && hint) {
      // 출처별 시도: 기본가 옵션명 각각(5개 이하일 때만) + 고시 단일 중량.
      const baseTries = hint.baseOpts.length <= 5 ? hint.baseOpts : [];
      const inputs = [...baseTries.map((o) => `${name} ${o}`), ...(hint.noticeWeight ? [`${name} ${hint.noticeWeight}`] : [])];
      const tries = await Promise.all(inputs.map(async (pn) => {
        const e2 = await run(pn);
        return { ext: e2, need: placeholderOptionNames(e2.warnings) };
      }));
      const baseCount = baseTries.length;
      // 채울 수 있는 필수옵션 = 값을 낸 출처가 하나 이상이고, 낸 값이 전부 같고,
      //   기본가 옵션이 여럿이면 그 **전부가** 값을 냈을 때(일부가 "통깨"처럼 중량이 없으면 무엇을 파는지 모름).
      const agreed = needsInput.filter((nm) => {
        const vals = tries.map((t) => (t.need.includes(nm) ? null : optValue(t.ext, nm)));
        const baseVals = vals.slice(0, baseCount);
        if (baseCount > 1 && baseVals.some((v) => !v)) return false;
        const real = vals.filter((v): v is string => !!v);
        return real.length > 0 && real.every((v) => v === real[0]);
      });
      // 채운 시도들은 다른 옵션(수량 등)까지 같은 값을 내야 한다 — 하나라도 다르면 확정 불가.
      const filledTries = tries.filter((t) => agreed.length > 0 && agreed.every((nm) => !t.need.includes(nm)));
      const consistent = filledTries.length > 0 && filledTries.every((t) => optSig(t.ext) === optSig(filledTries[0].ext));
      // 개수 검산: 보충에 쓴 원본 문구에 2 이상의 개수(30마리·5봉 등)가 있는데 결과 수량이 1이면
      //   추출기가 그 단위를 못 읽은 것이다(실측: "잡곡굴비30g 30마리" → 수량 1). 틀린 개수는 오배송 — 채우지 않는다.
      const extraText = inputs.map((s) => s.slice(name.length)).join(' ');
      const countsInSource = [...extraText.matchAll(COUNT_RE)].map((m) => parseInt(m[1], 10)).filter((n) => n > 1);
      const countOpt = filledTries[0]?.ext.buyOptions.find((b) => isCountLikeOption(b.name));
      const countMismatch = countsInSource.length > 0 && !!countOpt && !countsInSource.includes(parseInt(String(countOpt.value), 10));
      // 세트·선물·구성 상품인데 개수가 안 적혀 있으면 고시의 중량이 "한 봉"인지 "전체"인지 모른다 — 채우지 않는다.
      const setLike = /세트|선물|구성|모음|혼합팩|꾸러미/.test(`${name} ${extraText}`) && countsInSource.length === 0;
      if (agreed.length > 0 && consistent && !countMismatch && !setLike) {
        ext = filledTries[0].ext;
        needsInput = placeholderOptionNames(ext.warnings);
        sourceFilled = agreed.filter((n) => !needsInput.includes(n));
        if (sourceFilled.length === 0) sourceFilled = undefined;
      }
    }
    return {
      uid: p.uid,
      buyOptions: ext.buyOptions,
      confidence: ext.confidence,
      warnings: ext.warnings,
      ambiguous: ext.ambiguous,
      optionCandidates: ext.optionCandidates,
      needsInput,
      sourceFilled,
    };
  } catch (e) {
    return {
      uid: p.uid, buyOptions: [], confidence: 0,
      warnings: [e instanceof Error ? e.message : '옵션 추출 실패'],
    };
  }
}
