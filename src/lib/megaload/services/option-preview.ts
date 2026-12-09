// 올인원 검수 화면의 구매옵션 미리보기 — 계산부. 라우트는 인증·DB 조회만 맡는다.
//   등록 경로(preflight-builder)와 같은 extractOptionsEnhanced 를 써서 미리보기≠실제 를 막는다.
//
// ⚠️ 정확성이 최우선이다 — 틀린 중량·개수는 곧 잘못 들어온 주문이다.
//    상품명에 없는 필수옵션은 원본(네이버)에서 보충하되, 답이 **하나로 확정될 때만** 채운다.
//    출처가 여러 값을 말하거나 서로 다르면 채우지 않고 사람에게 묻는다(needsInput).
import { extractOptionsEnhanced, normalizeNameForExtraction } from './option-extractor';
import { resolveSourceOptions, labeledDetailWeight, mergeWeightHints, type SourceOption } from './source-option-raw';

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
  /**
   * 원본 옵션이 여러 개라 **옵션별로** 등록되는 경우 그 계획(등록 경로와 같은 계산).
   * 있으면 단일 옵션칸(needsInput)은 쓰지 않는다. addPrice 는 원본 추가금 — 판매가는 마진 비율로 환산.
   */
  variants?: { optionName: string; addPrice: number; values: string }[];
  /** 옵션별 등록에서 확정 못 해 빠지는 원본 옵션 */
  droppedOptions?: { optionName: string; reason: string }[];
}

/** 원본 상품에서 뽑은 보충 단서 */
export interface SourceHint {
  /** 기본가 옵션명들(추가금 0원·품절 아님) */
  baseOpts: string[];
  /** 상품정보고시(없으면 상세 본문의 표기 항목)에 **단 하나로** 적힌 중량/용량 표기(여러 개면 null) */
  noticeWeight: string | null;
  /** 원본엔 옵션이 있다는데 읽지 못했다 — 상품명 기준 값이 기본가 옵션과 다를 수 있음을 알린다 */
  unresolved?: boolean;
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
  const found = noticeWeights(notice);
  return found.size === 1 ? [...found.values()][0] : null;
}

/** 고시에 적힌 중량/용량 표기 전부(정규화값 → 원문 표기). */
function noticeWeights(notice: unknown): Map<string, string> {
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
  return found;
}

/** 수집된 원본 상세(detail 의 일부) — 라우트가 DB 에서 읽어 그대로 넘긴다 */
export interface SourceDetailRow {
  options?: unknown;
  optionRaw?: unknown;
  optionsComplete?: unknown;
  notice?: unknown;
  detailText?: unknown;
}

/**
 * 원본 상세 → 등록 경로가 쓰는 두 가지: 옵션별 등록용 옵션 목록 + 단일 등록용 단서.
 * 미리보기(option-preview)와 등록(batch)이 **같은 함수**를 써서 화면≠실제 를 막는다.
 *   - options: 이름·추가금이 확정된 옵션(수집기의 조합형, 없으면 optionRaw 해석)
 *   - hint.baseOpts: 기본가 옵션명. 추가금을 모르는 옵션은 전부 넣는다 — 모두 같은 값일 때만 채워진다.
 *   - hint.noticeWeight: 고시의 단일 중량, 고시에 중량이 없으면 상세 본문 표기 항목의 단일 중량.
 *     고시가 여러 중량을 나열하면 본문으로 대신하지 않는다(나열형은 어느 게 기본가인지 모른다).
 */
export function buildSourceHint(row: SourceDetailRow | null | undefined): { options: SourceOption[]; hint: SourceHint } {
  const src = resolveSourceOptions(row);
  const nw = noticeWeights(row?.notice);
  const noticeWeight = nw.size > 1
    ? null
    : mergeWeightHints(nw.size === 1 ? [...nw.values()][0] : null, labeledDetailWeight(row?.detailText));
  return {
    options: src.options,
    hint: {
      baseOpts: src.options.length > 0 ? baseOptionNames(src.options) : src.hintNames,
      noticeWeight,
      unresolved: src.unresolved,
    },
  };
}

/**
 * 순수 "수량/개수(총 판매 개수)" 옵션인지 — 원본명에 개수 표기가 없으면 1개로 봐도 안전한 항목.
 *   사용자 규칙: "갯수가 원본명에 없으면 1개인 거야" → 이런 옵션은 등록차단(needsInput)에서 제외.
 *   ⚠️ '개당 중량/개당 용량'(농산물·식품에서 쿠팡윙이 실제 값을 요구) 은 제외 대상이 아니다 —
 *      이름에 '수량/개수'가 없으므로 아래 정규식에 걸리지 않아 그대로 차단 유지된다.
 */
export function isCountLikeOption(name: string): boolean {
  return /수량|개수|갯수|입수/.test(name) && !/중량|용량|무게|부피/.test(name);
}

/**
 * 추출기 경고에서 "억지 기본값/추출실패" 필수옵션명을 뽑아낸다.
 * 예: `'개당 용량' → 기본값 "1ml" 사용`, `필수 옵션 '개당 중량' 값을 추출할 수 없습니다`,
 *     `택1 필수 옵션 '개당 용량/개당 중량' 중 하나도 추출할 수 없습니다`.
 * 단, 순수 수량/개수 옵션은 기본값 1개로 등록해도 되므로 차단 목록에서 뺀다.
 */
export function placeholderOptionNames(warnings: string[]): string[] {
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
export const COUNT_RE = /(\d+)\s*(?:마리|봉지|봉|팩|개입|개|입|구|포|병|캔|장|매|통|상자|박스|box|세트|set|ea|EA|p|P)(?![a-zA-Z가-힣])/g;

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

    // 다른 상품(사은품·끼워팔기)이 기본가 옵션으로 걸려 있으면 근거로 쓰지 않는다.
    if (hint) hint = { ...hint, baseOpts: hint.baseOpts.filter((o) => relatedToTitle(o, name)) };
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
      // 추출기와 같은 정규화를 거친 문구로 센다("5kg 36개 내외"의 36은 내용물 설명이지 판매 수량이 아니다)
      const countsInSource = [...normalizeNameForExtraction(extraText, filledTries[0]?.ext.buyOptions || []).matchAll(COUNT_RE)].map((m) => parseInt(m[1], 10)).filter((n) => n > 1);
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
    // 상품명이 말하는 값과 **기본가 옵션**이 말하는 값이 다르면 기본가 옵션이 맞다 — 판매가가 그 옵션의 값이다.
    //   예: 상품명 "참깨 1kg", 기본가(추가금 0원) 옵션 "참깨 500g" → 이 가격에 파는 건 500g.
    //   기본가 옵션이 여러 개인데 서로 다른 값이면 무엇을 파는지 모른다 → 사람에게 묻는다.
    if (hint && hint.baseOpts.length > 0 && hint.baseOpts.length <= 5 && needsInput.length === 0) {
      const baseRuns = await Promise.all(hint.baseOpts.map(async (bo) => {
        const e3 = await run(bo);
        return { name: bo, ext: e3, need: placeholderOptionNames(e3.warnings) };
      }));
      const corrected: string[] = [];
      for (const b of ext.buyOptions) {
        const countLike = isCountLikeOption(b.name);
        const vals = baseRuns.map((r) => {
          if (r.need.includes(b.name)) return null;
          // 개수는 옵션명에 개수 표기가 실제로 있을 때만 근거로 본다(없으면 추출기 기본값 1 이라 근거가 아니다).
          if (countLike && [...normalizeNameForExtraction(r.name, r.ext.buyOptions).matchAll(COUNT_RE)].length === 0) return null;
          return optValue(r.ext, b.name);
        });
        const known = vals.filter((v): v is string => !!v);
        if (known.length === 0) continue;                 // 기본가 옵션이 이 항목을 말하지 않음 — 상품명 값 유지
        const titleVal = `${b.value}${b.unit || ''}`;
        const allSame = known.every((v) => v === known[0]);
        if (!allSame || known.length !== baseRuns.length) {
          // 기본가 옵션끼리 값이 갈림(또는 일부만 말함) → 확정 불가
          if (!countLike && !needsInput.includes(b.name)) needsInput.push(b.name);
          continue;
        }
        if (known[0] !== titleVal) {
          const src = baseRuns[0].ext.buyOptions.find((x) => x.name === b.name)!;
          b.value = src.value;
          b.unit = src.unit;
          corrected.push(b.name);
        }
      }
      if (corrected.length > 0) sourceFilled = [...new Set([...(sourceFilled || []), ...corrected])];
    }
    // 최종 검산 — 상품명·기본가 옵션·고시 원문과 개당 중량×수량이 맞아야 한다. 안 맞으면 묻는다.
    if (needsInput.length === 0) {
      const evidence = [name, ...(hint?.baseOpts || []), hint?.noticeWeight || ''].join(' ');
      const qerr = validateQuantity(evidence, ext.buyOptions);
      if (qerr) {
        const wName = ext.buyOptions.find((b) => /중량|용량|무게/.test(b.name) && !isCountLikeOption(b.name))?.name;
        if (wName) { needsInput.push(wName); ext.warnings.push(`수량 검산 실패: ${qerr}`); }
        if (sourceFilled) sourceFilled = sourceFilled.filter((n) => n !== wName);
      }
    }
    if (hint?.unresolved) {
      ext.warnings.push('원본 옵션을 읽지 못했습니다 — 상품명 기준 값이라 판매가의 기준 옵션과 다를 수 있습니다. 원본 페이지에서 확인하세요.');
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

// ── 수량 검산 ────────────────────────────────────────────────────────────
// 추출기는 "4kg (2kgx2개포장)" 을 개당 4kg × 2개(=8kg)로, "5kgX2" 를 5kg × 1개로 읽는 등
// 총량과 묶음을 섞는 경우가 있다(실측). 등록값(개당 중량 × 수량)이 원문이 말하는 양과 맞는지 확인한다.
//   R1 개당 중량은 원문에 실제로 적힌 중량이어야 한다
//   R2 개당 중량 × 수량은 원문이 말하는 총량(단독 표기 또는 "a x n" 의 곱) 중 하나여야 한다
//   R3 원문에 "a x n"(a=개당 중량)이 있으면 수량은 n 이어야 한다
const Q_UNIT: Record<string, number> = { mg: 0.001, g: 1, kg: 1000, ml: 1, l: 1000 };
function qNorm(n: string, u: string): number | null {
  const f = Q_UNIT[u.toLowerCase()];
  const v = parseFloat(n.replace(',', '.'));
  return f != null && isFinite(v) ? Math.round(v * f * 1000) / 1000 : null;
}
export function validateQuantity(text: string, buyOptions: { name: string; value: string; unit?: string }[]): string | null {
  // 추출기와 같은 정규화(키로→kg, 내용물 개수 제거)를 거친 문구로 검산한다 — 다르면 추출값과 원문이 엇갈려 멀쩡한 옵션이 빠진다.
  text = normalizeNameForExtraction(String(text || ''), buyOptions);
  const wOpt = buyOptions.find((b) => /중량|용량|무게/.test(b.name) && !isCountLikeOption(b.name));
  if (!wOpt) return null;
  let w: number | null = null;
  if (String(wOpt.unit || '').trim()) w = qNorm(String(wOpt.value), String(wOpt.unit).trim());
  else {
    const mm = String(wOpt.value).trim().toLowerCase().match(/^(\d+(?:[.,]\d+)?)\s*(kg|mg|g|ml|l)$/);
    if (mm) w = qNorm(mm[1], mm[2]);
  }
  if (w == null) return null;   // 단위형이 아님(STRING 등) — 검산 대상 아님
  const cOpt = buyOptions.find((b) => isCountLikeOption(b.name));
  const c = cOpt ? parseInt(String(cOpt.value), 10) || 1 : 1;
  const t = String(text || '').toLowerCase();
  const singles = [...t.matchAll(/(\d+(?:[.,]\d+)?)\s*(kg|mg|g|ml|l)(?![a-wyz])/g)].map((m) => qNorm(m[1], m[2])).filter((x): x is number => x != null);
  if (singles.length === 0) return null;  // 원문에 중량이 없으면(다른 출처에서 온 값) 여기선 판단하지 않는다
  const pairs: [number, number][] = [];
  for (const m of t.matchAll(/(\d+(?:[.,]\d+)?)\s*(kg|mg|g|ml|l)\s*\)?\s*[x×*]\s*(\d+)/g)) {
    const a = qNorm(m[1], m[2]); if (a != null) pairs.push([a, parseInt(m[3], 10)]);
  }
  for (const m of t.matchAll(/(\d+(?:[.,]\d+)?)\s*(kg|mg|g|ml|l)\s*[,/]?\s*(\d+)\s*(개|봉|팩|병|입|상자|박스|포|캔)/g)) {
    const a = qNorm(m[1], m[2]); if (a != null) pairs.push([a, parseInt(m[3], 10)]);
  }
  if (!singles.includes(w)) return `개당 중량 ${w}이(가) 원문에 없음`;
  // "개당 220g" / "1통당 2kg" / "1마리당 300g" 처럼 **낱개 중량이 명시**되고 개수(N개·N입)가 따로 적혀 있으면 w × c 가 맞다.
  //   예: "대과 10개(개당220g내외)", "개당1.5kg 파인애플 3개", "후숙아보카도 4입(개당220g내외)"
  const perUnitWs = [...t.matchAll(/(?:개당|1개당|개\s*당|1통\s*당|통당|1마리\s*당|마리당|1송이\s*당|송이당)\s*약?\s*(\d+(?:[.,]\d+)?)\s*(kg|g|ml|l)(?![a-wyz])/g)]
    .map((m) => qNorm(m[1], m[2])).filter((x): x is number => x != null);
  if (perUnitWs.includes(w) && c > 1 && new RegExp('(?<![\\d.])' + c + '\\s*(?:개입|개|입|통|송이|팩|봉|병)(?![가-힣])').test(t)) return null;
  const totals = new Set<number>([...singles, ...pairs.map(([a, n]) => Math.round(a * n * 1000) / 1000)]);
  if (!totals.has(Math.round(w * c * 1000) / 1000)) return `개당 ${w} × ${c}개가 원문의 어떤 양과도 맞지 않음`;
  const bound = pairs.filter(([a, n]) => a === w && n > 1);
  if (bound.length > 0 && !bound.some(([, n]) => n === c)) return `원문은 ${w} × ${bound.map(([, n]) => n).join('/')}인데 수량 ${c}`;
  return null;
}

/** 옵션명의 단어(한글·영문 2자 이상, 숫자·단위 제외) */
function words(s: string): string[] {
  return (String(s).toLowerCase()
    // 숫자+단위·개수·크기·날짜 표현은 상품을 말하지 않는다("13과", "8미", "4호", "11월 7일", "90그램")
    .replace(/\d+(?:\.\d+)?\s*(kg|g|그램|키로|킬로|ml|l|개입|개|봉지|봉|팩|입|상자|박스|box|세트|과|미|호|구|수|마리|송이|통|알|월|일|시|브릭스|brix|x)?/gi, ' ')
    .match(/[가-힣a-z]{2,}/g) || [])
    .filter((w) => !/^(국산|국내산|수입|중국산|햇|년산|프리미엄|특|상|용기|봉투|지퍼백|파우치|할인|무료배송|선택|옵션|구성|추가|증정)$/.test(w));
}
/** 상품을 말하지 않는 단어인가 — 이것만으로 된 옵션은 크기·등급 선택이다 */
function isDescriptorWord(w: string): boolean {
  return !([w]
    // 용도·등급·크기 표현("데코용", "가정용", "과수랜덤", "못난이", "대과")은 상품을 말하지 않는다 — 끼워팔기 판정에서 뺀다.
    //   이걸 단어로 치면 "데코용 300g 1상자(15-36)과수랜덤" 이 상품명(…딸기)과 무관한 옵션으로 빠졌다(2026-12-09 딸기 실측).
    .filter((w) => !/^[가-힣]{1,3}용$/.test(w) && !/(랜덤|혼합)$/.test(w)
      && !/^(못난이|흠과|파지|정품|특품|상품|중품|하품|실속|실속형|알뜰|한정|당일|산지|직송|수확|가정|선물|로얄|명품|최상급|상급|고급|일반|가정용|선물용|흠|b급|a급)+(과|품)?$/.test(w)
      && !/^(왕|특|대|중|소|꼬마|미니|점보|대왕|특대|왕특|왕특대|중대|중소|소중|대중|특대형|대형|중형|소형|정품소|정품대|정품중)+(과|과일|사이즈|크기|형)?$/.test(w)
      // 원산지·나라: "페루산", "베트남", "중국"
      && !/^[가-힣]{1,4}산$/.test(w)
      && !/^(국내|국산|중국|베트남|태국|페루|칠레|미국|호주|뉴질랜드|필리핀|인도|인도네시아|에콰도르|멕시코|스페인|남아공|이스라엘|노르웨이|러시아|일본|대만|브라질|아르헨티나|캐나다|과테말라|바누아트)$/.test(w)
      // 수량·중량 수식어, 배송 문구
      && !/^(이하|이상|내외|이내|정도|전후|안팎|내|약|실중량|총중량|과일무게|무게|중량|크기|사이즈|개당|박스당|크기혼합|과수|원물|손질후|손질전|생물|냉동|냉장|활|급냉|발송|당일발송|배송|도착|도착보장|출고|주문|예약|오전|오후|이전|이후|까지|특가|특가할인|요일|월요일|화요일|수요일|목요일|금요일|토요일|일요일|택배|제주|도서산간)$/.test(w))).length;
}
/**
 * 옵션이 이 상품의 것인가 — 옵션명 단어 중 하나라도 상품명에 들어 있으면 관련.
 * 단어가 없는 옵션("4kg", "1kg x 2봉")은 크기 선택이므로 관련으로 본다.
 */
export function relatedToTitle(optionName: string, title: string): boolean {
  // 옵션 단어가 상품명에 하나라도 있으면 관련. 없더라도 단어가 전부 크기·등급·용도·원산지·배송 표현이면
  //   ("4kg 소과 26과내외", "데코용 300g 1상자 과수랜덤") 크기 선택이라 관련으로 본다.
  const ws = words(optionName);
  if (ws.length === 0 || ws.every(isDescriptorWord)) return true;
  const t = String(title).toLowerCase().replace(/\s+/g, '');
  // 옵션 단어의 3글자 조각(2글자 단어는 그대로) 중 하나라도 상품명에 있으면 같은 상품으로 본다.
  //   "서리태콩" ↔ "볶은서리태" 는 관련, "땡큐미역" ↔ "잡곡굴비…" 나 "대마종자유" ↔ "햄프씨드 대마씨" 는 무관.
  return ws.some((w) => {
    if (w.length <= 2) return t.includes(w);
    for (let i = 0; i + 3 <= w.length; i++) if (t.includes(w.slice(i, i + 3))) return true;
    // 4글자 합성어가 상품명 두 단어의 결합이면 관련("백도황도" ↔ "황도 백도")
    if (w.length === 4 && t.includes(w.slice(0, 2)) && t.includes(w.slice(2))) return true;
    return false;
  });
}

