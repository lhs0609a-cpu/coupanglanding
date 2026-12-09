// ============================================================
// 원본(네이버) 옵션 → 쿠팡 옵션별 아이템
//
// 소싱 상품의 약 47%가 옵션이 여러 개이고(300g / 1kg / 2kg …) 그중 대부분이 옵션마다 가격이 다르다.
// 예전엔 그중 하나의 가격·중량으로 단일 상품을 올렸다 — 나머지 정보는 버려지고, 고른 게 틀리면 오주문이다.
// 여기서 옵션마다 **자기 이름에서** 중량·개수를 뽑고, 같은 마진 비율로 가격을 매겨 아이템으로 만든다.
//
// ⚠️ 정확성 원칙: 확정 못 한 옵션은 **추측하지 않고 뺀다**(올리지 않는다). 다음 중 하나면 그 옵션은 제외:
//   - 필수 구매옵션을 옵션명·상품명 어디서도 못 뽑음(억지 기본값)
//   - 옵션명에 2 이상의 개수(30마리 등)가 있는데 뽑은 수량이 다름
//   - 다른 옵션과 구매옵션 값이 완전히 같음(쿠팡에서 구분이 안 되고, 어느 게 어느 건지 모름)
//   확정된 옵션이 2개 미만이면 옵션별 등록을 하지 않는다(null) — 단일 등록 경로가 맡는다.
// ============================================================

import { extractOptionsEnhanced, normalizeNameForExtraction } from './option-extractor';
import { placeholderOptionNames, isCountLikeOption, COUNT_RE, relatedToTitle, validateQuantity } from './option-preview';
export { relatedToTitle };
import type { OptionVariant } from './coupang-product-builder';

export interface NaverOption { optionName?: string; price?: number; stock?: number; soldOut?: boolean }

export type PlannedVariant = OptionVariant & { addPrice: number };

export interface VariantPlan {
  variants: PlannedVariant[];
  /** 확정 못 해 뺀 옵션 — 사람에게 보여 준다 */
  dropped: { optionName: string; reason: string }[];
}

/** smartstore/brand 상품 URL → 네이버 상품번호. 아니면 null. */
export function naverProductNoFromUrl(url?: string | null): string | null {
  const m = String(url || '').match(/(?:smartstore|brand)\.naver\.com\/[^/?#]+\/products\/(\d+)/);
  return m ? m[1] : null;
}

/** 원가 → 판매가 비율을 옵션 추가금에도 똑같이 적용(마진율 유지). 10원 단위 올림. */
export function variantSalePrice(sellingPrice: number, sourcePrice: number, addPrice: number): number {
  const ratio = sellingPrice / sourcePrice;
  return Math.ceil(((sourcePrice + addPrice) * ratio) / 10) * 10;
}

export async function planVariants(input: {
  title: string;
  categoryCode: string;
  categoryPath?: string;
  options: unknown;
  sellingPrice: number;
  sourcePrice: number;
}): Promise<VariantPlan | null> {
  const list = (Array.isArray(input.options) ? input.options : []) as NaverOption[];
  const live = list.filter((o) => o && typeof o.optionName === 'string' && o.optionName.trim() && !o.soldOut);
  if (live.length < 2) return null;
  if (!(input.sourcePrice > 0) || !(input.sellingPrice > 0)) return null;

  const dropped: VariantPlan['dropped'] = [];
  const resolved: { o: NaverOption; buyOptions: NonNullable<OptionVariant['buyOptions']>; unitCount?: number; sig: string }[] = [];
  for (const o of live) {
    const name = o.optionName!.trim();
    // 다른 상품을 옵션으로 끼워 판 것(예: 잡곡 상품에 "땡큐미역")은 이 상품이 아니다 — 뺀다.
    if (!relatedToTitle(name, input.title)) { dropped.push({ optionName: name, reason: '상품명과 다른 상품(끼워팔기·사은품)' }); continue; }
    // 중량·개수는 **옵션명에서만** 뽑는다. 상품명을 보충으로 쓰면 "햄프씨드 1kg" 옵션이 상품명의
    // "(500gx2)" 때문에 2개가 됐다(실측). 옵션명에 없으면 확정 불가로 빠진다.
    const ext = await extractOptionsEnhanced({
      productName: name,
      categoryCode: input.categoryCode,
      categoryPath: input.categoryPath,
    });
    const need = placeholderOptionNames(ext.warnings);
    if (need.length > 0) { dropped.push({ optionName: name, reason: need.join('·') + ' 확정 불가' }); continue; }
    // 추출기와 같은 정규화를 거친 이름으로 센다("5kg 36개 내외"의 36은 내용물 설명)
    const counts = [...normalizeNameForExtraction(name, ext.buyOptions).matchAll(COUNT_RE)].map((m) => parseInt(m[1], 10)).filter((n) => n > 1);
    const countOpt = ext.buyOptions.find((b) => isCountLikeOption(b.name));
    if (counts.length > 0 && countOpt && !counts.includes(parseInt(String(countOpt.value), 10))) {
      dropped.push({ optionName: name, reason: '개수 불일치(옵션명 ' + counts.join('/') + ' ≠ 추출 ' + countOpt.value + ')' });
      continue;
    }
    const qerr = validateQuantity(name, ext.buyOptions);
    if (qerr) { dropped.push({ optionName: name, reason: '수량 검산 실패: ' + qerr }); continue; }
    const sig = JSON.stringify(ext.buyOptions.map((b) => [b.name, String(b.value) + (b.unit || '')]).sort());
    resolved.push({ o, buyOptions: ext.buyOptions, unitCount: ext.totalUnitCount, sig });
  }
  // 구매옵션 값이 같은 옵션끼리는 구분할 수 없다 — 전부 뺀다(하나만 고르는 것도 추측이다).
  const sigCount = new Map<string, number>();
  for (const r of resolved) sigCount.set(r.sig, (sigCount.get(r.sig) || 0) + 1);
  const unique = resolved.filter((r) => {
    if ((sigCount.get(r.sig) || 0) > 1) {
      dropped.push({ optionName: r.o.optionName!.trim(), reason: '다른 옵션과 중량·개수가 같아 구분 불가' });
      return false;
    }
    return true;
  });
  if (unique.length < 2) return null;

  const variants: PlannedVariant[] = unique.map((r) => {
    const addPrice = Number(r.o.price) || 0;
    const salePrice = variantSalePrice(input.sellingPrice, input.sourcePrice, addPrice);
    return {
      optionName: r.o.optionName!.trim().slice(0, 100),
      salePrice,
      originalPrice: Math.ceil((salePrice * 1.5) / 100) * 100,
      stock: r.o.stock && r.o.stock > 0 ? Math.min(r.o.stock, 999) : undefined,
      buyOptions: r.buyOptions,
      unitCount: r.unitCount && r.unitCount > 0 ? r.unitCount : undefined,
      addPrice,
    };
  }).filter((v) => v.salePrice >= 100);
  if (variants.length < 2) return null;
  // 기본가(추가금 0원) 옵션이 빠졌으면 옵션별 등록을 하지 않는다 — 판매가의 기준 상품이 확인 안 된 것이다.
  if (!variants.some((v) => v.addPrice === 0)) return null;
  return { variants, dropped };
}
