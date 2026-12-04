// ============================================================
// 구매옵션 등록 전 미리보기 — 올인원 검수 화면용
//
// 올인원 텍스트 생성(로컬 LLM)은 옵션을 상품명에서 지어내 "무알콜=무알콜"
// 같은 무의미 값을 만든다. 그런데 실제 등록(preflight-builder)은 그 LLM 값을
// 쓰지 않고 **카테고리 buyOptions 스키마 기반 extractOptionsEnhanced** 로
// 원본 상품명에서 진짜 옵션(용량 750ml, 수량 24개 등)을 재추출한다.
//
// → 검수 화면이 이 엔드포인트로 "실제 등록될 옵션"을 미리 받아 카드에 채운다.
//   등록 경로(preflight-builder)와 **같은 함수**를 써서 미리보기≠실제 를 방지한다.
// ============================================================

import { NextRequest, NextResponse } from 'next/server';
import { createClient, createServiceClient } from '@/lib/supabase/server';
import {
  buildOptionPreview, buildSourceHint,
  type OptionPreviewInput, type SourceHint, type SourceDetailRow,
} from '@/lib/megaload/services/option-preview';
import { planVariants } from '@/lib/megaload/services/source-variants';

export type { OptionPreviewResult } from '@/lib/megaload/services/option-preview';

export const maxDuration = 60;

export async function POST(req: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const body = await req.json() as { products?: OptionPreviewInput[] };
    const products = body.products || [];
    if (products.length === 0) return NextResponse.json({ results: [] });

    // 원본(네이버) 단서 일괄 조회 — 실패해도 미리보기는 상품명만으로 계속한다(그땐 사람에게 묻는다).
    const hints = new Map<string, SourceHint>();
    const rawOptions = new Map<string, unknown>();
    const sourceIds = [...new Set(products.map((p) => String(p.sourceId || '').trim()).filter((s) => /^\d+$/.test(s)))];
    if (sourceIds.length > 0) {
      try {
        const service = await createServiceClient();
        const { data } = await service.from('sh_naver_sourcing_products')
          .select('product_no, options:detail->options, optionRaw:detail->optionRaw, optionsComplete:detail->optionsComplete, notice:detail->notice, detailText:detail->>detailText')
          .in('product_no', sourceIds.slice(0, 500));
        for (const row of (data || []) as ({ product_no: string } & SourceDetailRow)[]) {
          // 수집기가 못 읽은 옵션(조합형 외)은 optionRaw 에서, 중량은 고시·상세 본문에서 보충한다.
          const src = buildSourceHint(row);
          rawOptions.set(String(row.product_no), src.options);
          hints.set(String(row.product_no), src.hint);
        }
      } catch { /* 원본 조회 실패 — 상품명만으로 진행 */ }
    }

    const results = await Promise.all(products.map(async (p) => {
      const sid = p.sourceId ? String(p.sourceId) : '';
      // 원본 옵션이 여러 개면 등록 경로(batch)와 같은 계산으로 옵션별 계획을 먼저 세운다.
      if (sid && rawOptions.has(sid) && p.categoryCode) {
        try {
          const plan = await planVariants({
            title: (p.productName || p.displayName || '').trim(),
            categoryCode: String(p.categoryCode), categoryPath: p.categoryPath,
            options: rawOptions.get(sid),
            // 미리보기는 추가금만 돌려주고 판매가는 화면이 마진 비율로 환산한다 — 여기선 계산용 기준값.
            sellingPrice: 10_000, sourcePrice: 10_000,
          });
          if (plan) {
            return {
              uid: p.uid, buyOptions: [], confidence: 1, warnings: [], needsInput: [],
              variants: plan.variants.map((v) => ({
                optionName: v.optionName, addPrice: v.addPrice,
                values: (v.buyOptions || []).map((b) => `${b.name} ${b.value}${b.unit || ''}`).join(' · '),
              })),
              droppedOptions: plan.dropped,
            };
          }
        } catch { /* 계획 실패 — 단일 경로로 */ }
      }
      return buildOptionPreview(p, sid ? hints.get(sid) : undefined);
    }));
    return NextResponse.json({ results });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : '옵션 미리보기 실패' },
      { status: 500 },
    );
  }
}
