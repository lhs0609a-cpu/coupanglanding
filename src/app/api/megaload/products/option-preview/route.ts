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
import { extractOptionsEnhanced } from '@/lib/megaload/services/option-extractor';

export const maxDuration = 60;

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

/**
 * 원본 상품의 **기본가 옵션명** — 판매가가 기준으로 삼는 그 옵션(추가금 0원, 품절 아님).
 * 상품명에 중량이 없어도 옵션명엔 있는 경우가 많다(실측: 개당 중량 미기재 79건 중 29건).
 */
function baseOptionName(opts: unknown): string | null {
  if (!Array.isArray(opts)) return null;
  const list = opts as { optionName?: string; price?: number; soldOut?: boolean }[];
  const live = list.filter((o) => o && typeof o.optionName === 'string' && o.optionName.trim() && !o.soldOut);
  const base = live.find((o) => !o.price) ?? null;
  return base?.optionName?.trim() || null;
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

interface ReqProduct {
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

export async function POST(req: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const body = await req.json() as { products?: ReqProduct[] };
    const products = body.products || [];
    if (products.length === 0) return NextResponse.json({ results: [] });

    // 원본 옵션명 일괄 조회 — 실패해도 미리보기는 상품명만으로 계속한다.
    const baseOptBySource = new Map<string, string>();
    const sourceIds = [...new Set(products.map((p) => String(p.sourceId || '').trim()).filter((s) => /^\d+$/.test(s)))];
    if (sourceIds.length > 0) {
      try {
        const service = await createServiceClient();
        const { data } = await service.from('sh_naver_sourcing_products')
          .select('product_no, options:detail->options')
          .in('product_no', sourceIds.slice(0, 500));
        for (const row of (data || []) as { product_no: string; options: unknown }[]) {
          const nm = baseOptionName(row.options);
          if (nm) baseOptBySource.set(String(row.product_no), nm);
        }
      } catch { /* 원본 조회 실패 — 상품명만으로 진행 */ }
    }

    const results: OptionPreviewResult[] = await Promise.all(products.map(async (p) => {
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
        // 상품명으로 못 채운 필수옵션이 있으면 원본 기본옵션명을 덧붙여 한 번 더 뽑는다.
        const baseOpt = p.sourceId ? baseOptBySource.get(String(p.sourceId)) : undefined;
        if (needsInput.length > 0 && baseOpt) {
          const ext2 = await run(`${name} ${baseOpt}`);
          const need2 = placeholderOptionNames(ext2.warnings);
          const filled = needsInput.filter((n) => !need2.includes(n));
          if (filled.length > 0) {
            ext = ext2;
            needsInput = need2;
            sourceFilled = filled;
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
    }));

    return NextResponse.json({ results });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : '옵션 미리보기 실패' },
      { status: 500 },
    );
  }
}
