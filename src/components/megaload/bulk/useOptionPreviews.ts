'use client';

/**
 * 수동검수 목록용 구매옵션 미리보기 — 등록 서버와 **같은 계산**(option-preview 라우트)을 줄마다 미리 받는다.
 * 그래서 목록에서 바로 "자동 확정 / 옵션별 등록 / 입력 필요"를 보여 줄 수 있다(펼치지 않아도 됨).
 * 카테고리·원본명이 바뀐 줄만 다시 묻는다.
 */
import { useEffect, useRef, useState } from 'react';
import type { EditableProduct } from './types';
import type { OptionPreviewResult } from '@/app/api/megaload/products/option-preview/route';
import { resolveAgriWeight } from './option-candidates';

export type OptionPreviewMap = Record<string, OptionPreviewResult>;

function naverNo(url?: string): string | undefined {
  const m = String(url || '').match(/(?:smartstore|brand)\.naver\.com\/[^/?#]+\/products\/(\d+)/);
  return m ? m[1] : undefined;
}
const keyOf = (p: EditableProduct) => `${p.uid}:${p.editedCategoryCode}:${p.name}`;

export function useOptionPreviews(products: EditableProduct[]): { previews: OptionPreviewMap; loading: boolean } {
  const [previews, setPreviews] = useState<OptionPreviewMap>({});
  const [loading, setLoading] = useState(false);
  const doneKeys = useRef<Map<string, string>>(new Map());   // uid → 마지막으로 물어본 key

  const want = products.filter((p) => p.selected && p.editedCategoryCode && doneKeys.current.get(p.uid) !== keyOf(p));
  const wantKey = want.map(keyOf).join('|');

  useEffect(() => {
    if (want.length === 0) return;
    let alive = true;
    const t = setTimeout(async () => {
      setLoading(true);
      try {
        for (let i = 0; i < want.length && alive; i += 40) {
          const chunk = want.slice(i, i + 40);
          const res = await fetch('/api/megaload/products/option-preview', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            signal: AbortSignal.timeout(60_000),
            body: JSON.stringify({
              products: chunk.map((p) => ({
                uid: p.uid, categoryCode: p.editedCategoryCode, categoryPath: p.editedCategoryName,
                productName: p.name, displayName: p.editedDisplayProductName, sourceId: naverNo(p.sourceUrl),
              })),
            }),
          }).catch(() => null);
          if (!res || !res.ok) continue;
          const data = await res.json().catch(() => ({})) as { results?: OptionPreviewResult[] };
          if (!alive) return;
          for (const p of chunk) doneKeys.current.set(p.uid, keyOf(p));
          setPreviews((prev) => {
            const next = { ...prev };
            for (const r of data.results || []) next[r.uid] = r;
            return next;
          });
        }
      } finally {
        if (alive) setLoading(false);
      }
    }, 400);
    return () => { alive = false; clearTimeout(t); };
    // wantKey 가 실제 의존성 — want 는 매 렌더 새 배열
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wantKey]);

  return { previews, loading };
}

export type OptionState = 'loading' | 'variants' | 'ok' | 'need' | 'none';

/** 사람이 아직 채우지 않은 필수옵션명(미리보기 기준). 농산물 중량은 별도 칸(editedAgriWeight)도 인정. */
export function missingOptions(p: EditableProduct, op?: OptionPreviewResult): string[] {
  if (!op || (op.variants && op.variants.length > 0)) return [];
  const agri = resolveAgriWeight(p.editedDisplayProductName, p.name, p.editedAgriWeight);
  return (op.needsInput || []).filter((n) => !(p.editedBuyOptionValues?.[n] || '').trim() && !(agri && /중량/.test(n)));
}

export function optionState(p: EditableProduct, op?: OptionPreviewResult): OptionState {
  if (!p.editedCategoryCode) return 'none';
  if (!op) return 'loading';
  if (op.variants && op.variants.length > 0) return 'variants';
  return missingOptions(p, op).length > 0 ? 'need' : 'ok';
}

/** 목록에서 보여 줄 "빠진 필수값" 한 항목 */
export interface MissingItem { key: string; label: string; kind: 'option' | 'field' }

const FIELD_LABEL: Record<string, string> = {
  name: '상품명', sellingPrice: '판매가', sourcePrice: '원가', category: '카테고리', images: '대표이미지',
  attributes: '필수속성', notices: '상품정보고시', contact: '고객센터 연락처', delivery: '출고지/반품지', stock: '재고',
};

/**
 * 이 상품이 등록되려면 **아직 채워야 하는 필수값 전부** — 구매옵션(쿠팡 카테고리가 필수로 요구하는 것만) +
 * 검증 오류(심각도 error 만: 쿠팡이 거절하는 것). 경고·권장 사항은 넣지 않는다(필수만 보여 준다).
 */
export function missingRequired(p: EditableProduct, op?: OptionPreviewResult): MissingItem[] {
  const out: MissingItem[] = [];
  const seen = new Set<string>();
  for (const e of p.validationErrors || []) {
    if (e.severity !== 'error') continue;
    const label = FIELD_LABEL[e.field] || e.message.slice(0, 14);
    const key = 'f:' + e.field + ':' + label;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ key, label, kind: 'field' });
  }
  for (const n of missingOptions(p, op)) out.push({ key: 'o:' + n, label: n, kind: 'option' });
  return out;
}
