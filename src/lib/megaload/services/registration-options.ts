// 등록 직전 구매옵션 확정 — 실제 등록(batch)과 카나리 테스트가 같은 경로를 타도록 공유한다.
// (카나리가 이 단계를 건너뛰면 원본 고시·옵션에서 채워지는 중량을 못 받아
//  "필수 구매옵션 값을 상품정보에서 찾지 못했습니다"로 실패한다. 2026-12-08)
import type { createServiceClient } from '@/lib/supabase/server';
import type { OptionVariant } from './coupang-product-builder';
import { planVariants, naverProductNoFromUrl } from './source-variants';
import { buildOptionPreview, buildSourceHint, type SourceDetailRow } from './option-preview';

export interface RegistrationOptionsProduct {
  uid?: string;
  productCode: string;
  name: string;
  sourceName?: string;
  sourceUrl?: string;
  categoryCode: string;
  categoryPath?: string;
  tags: string[];
  sellingPrice: number;
  sourcePrice: number;
  optionVariants?: OptionVariant[];
  buyOptionValuesOverride?: Record<string, string>;
}

/**
 * 등록 직전 구매옵션 확정(5.9). product 를 제자리에서 고친다(optionVariants / buyOptionValuesOverride).
 * 반환 error 가 있으면 그 상품은 등록하지 않는다.
 */
export async function resolveRegistrationOptions(
  service: Awaited<ReturnType<typeof createServiceClient>>,
  product: RegistrationOptionsProduct,
): Promise<{ error?: string; note?: string }> {
  if (product.optionVariants && product.optionVariants.length > 0) return {};   // 호출부가 이미 옵션별로 보냄
  const naverNo = naverProductNoFromUrl(product.sourceUrl);
  // 수집기가 못 읽은 옵션(조합형 외)은 optionRaw 에서, 중량은 고시·상세 본문에서 보충한다(미리보기와 같은 함수).
  let src: ReturnType<typeof buildSourceHint> | null = null;
  if (naverNo) {
    try {
      const { data } = await service.from('sh_naver_sourcing_products')
        .select('options:detail->options, optionRaw:detail->optionRaw, optionsComplete:detail->optionsComplete, notice:detail->notice, detailText:detail->>detailText')
        .eq('product_no', naverNo)
        .order('detail_at', { ascending: false, nullsFirst: false })
        .limit(1);
      const row = (data || [])[0] as SourceDetailRow | undefined;
      if (row) src = buildSourceHint(row);
    } catch (e) {
      console.warn('[batch] 네이버 원본 조회 실패 — 상품명만으로 확정 시도:', e instanceof Error ? e.message : e);
    }
  }
  const title = product.sourceName || product.name;

  // ① 옵션별 등록
  if (src) {
    const plan = await planVariants({
      title, categoryCode: product.categoryCode, categoryPath: product.categoryPath,
      options: src.options, sellingPrice: product.sellingPrice, sourcePrice: product.sourcePrice,
    });
    if (plan) {
      product.optionVariants = plan.variants.map(({ addPrice: _a, ...v }) => v);
      console.log(`[batch] 옵션별 등록 ${plan.variants.length}개: ${plan.variants.map((v) => `${v.optionName}=${(v.buyOptions || []).map((b) => `${b.value}${b.unit || ''}`).join('/')}@${v.salePrice}`).join(' | ')}`);
      return plan.dropped.length > 0
        ? { note: `원본 옵션 중 ${plan.dropped.length}개는 중량·개수를 확정 못 해 빼고 등록(${plan.dropped.slice(0, 3).map((d) => d.optionName).join(', ')}${plan.dropped.length > 3 ? ' 외' : ''})` }
        : {};
    }
  }

  // ② 단일 등록 — 미리보기와 같은 함수로 확정
  const prev = await buildOptionPreview(
    {
      uid: product.uid || product.productCode, categoryCode: product.categoryCode,
      productName: title, displayName: product.name, categoryPath: product.categoryPath,
      tags: product.tags, sourceId: naverNo || undefined,
    },
    src ? src.hint : undefined,
  );
  const ov: Record<string, string> = { ...(product.buyOptionValuesOverride || {}) };
  for (const nm of prev.sourceFilled || []) {
    if (ov[nm]?.trim()) continue;
    const o = prev.buyOptions.find((b) => b.name === nm);
    if (o) ov[nm] = `${o.value}${o.unit || ''}`;
  }
  const missing = (prev.needsInput || []).filter((n) => !ov[n]?.trim());
  if (missing.length > 0) {
    return { error: `필수옵션 확정 불가(${missing.join(', ')}) — 상품명·원본 옵션·고시 어디서도 하나로 정해지지 않아 등록하지 않았습니다(임시값 등록 방지).` };
  }
  if (Object.keys(ov).length > 0) product.buyOptionValuesOverride = ov;
  return (prev.sourceFilled?.length ?? 0) > 0 ? { note: `원본에서 ${prev.sourceFilled!.join('·')} 확정` } : {};
}
