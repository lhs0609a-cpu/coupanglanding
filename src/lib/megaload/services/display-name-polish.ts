// ============================================================
// 노출상품명 정리 — 모든 등록 경로(수동등록·올인원) 공통 마지막 단계
//
// 실측(최근 등록 400건): 생성된 노출명에
//   - 카테고리 경로 조각이 새어 들어감: "나물/잎줄기채소", "수산물/건어물", "쌀류 신선식품", "기타잡곡 농산물"
//   - 라벨·메타 찌꺼기: "core: 중국산 통깨 700g", "기장쌀 1kg 년대 수량 원산지", 끝의 ","
//   - 주관적 홍보어 도배: "고품질 … 프리미엄 … 엄선 … 식단관리 균형잡곡 …"(쿠팡 노출상품명 가이드 위반 소지)
//   - 음절 반복: "흰찰보리보리보리쌀"
// 이 함수는 **지우기만** 한다(새 단어를 만들지 않는다). 원본 상품명에 실제로 있는 단어는 지우지 않는다.
// ============================================================

/** 주관적·홍보성 수식어 — 원본 상품명에 없으면 뺀다. */
const PROMO = new Set([
  '고품질', '프리미엄', '엄선', '고급', '고급미', '최고급', '최상급', '최상', '최고', '명품', '특품', '특상품',
  '엄선곡물', '고급잡곡', '고급쌀', '고급백미', '프리미엄크림', '프리미엄우유',
  '식단관리', '균형잡곡', '균형식단', '균형식', '건강식단', '건강식', '영양곡물', '영양잡곡', '건강잡곡', '간편잡곡',
  '푸짐한', '실속', '실속형', '알차고', '토실한', '신선', '신선한', '가성비', '신상품', '최신형', '한정수량', '한정판', '특별한',
  '정성', '담백한', '깊은맛', '저자극', '순한', '편안한', '안전한', '인기', '베스트', '추천',
]);
/** 카테고리 상위 분류처럼 상품명에 의미 없는 분류어 */
const GENERIC_CAT = new Set(['식품', '신선식품', '농산물', '수산물', '축산물', '가공식품', '기타잡곡', '쌀류', '잡곡류', '과일류', '채소류', '건어물']);
/** 라벨·메타 단어(값 없이 이름만 남은 것) */
const META = new Set(['년대', '수량', '원산지', '중량', '용량', '제조사', '브랜드', '상품명', '모델명', '옵션', '선택',
  '수분율', '보관방법', '원재료', '원재료명', '유통기한', '소비기한', '제조일자', '상세페이지', '참조', '상세설명']);
/** 합성어 앞에 붙은 홍보어("엄선찹쌀", "고품질잡곡", "실속형잡곡") — 앞부분만 뗀다 */
const PROMO_PREFIX = /^(고품질|프리미엄|최고급|최상급|엄선|실속형|실속|고급)(?=[가-힣]{2,})/;

function tokens(s: string): string[] { return s.split(/\s+/).filter(Boolean); }
function norm(s: string): string { return s.replace(/\s+/g, '').toLowerCase(); }

/** "보리보리보리" 같은 2~3글자 연속 반복을 한 번으로 */
function collapseRepeats(t: string): string {
  return t.replace(/([가-힣]{2,3})\1+/g, '$1');
}

export function polishDisplayName(name: string, opts: { categoryPath?: string; sourceName?: string } = {}): string {
  let s = String(name || '').trim();
  if (!s) return s;
  const src = norm(opts.sourceName || '');
  const inSource = (t: string) => !!src && src.includes(norm(t));
  // 라벨 접두어: "core:", "노출명:", "상품명 -" 등
  s = s.replace(/^\s*(core|main|title|name|output|result|노출명|노출상품명|상품명)\s*[:：\-]\s*/i, '');
  // 단위 대문자 정리
  s = s.replace(/(\d)\s*KG\b/g, '$1kg').replace(/(\d)\s*ML\b/g, '$1ml');
  const catSegs = new Set(String(opts.categoryPath || '').split(/[>\s]+/).map((x) => x.trim()).filter((x) => x.length >= 2));
  const out: string[] = [];
  const seen = new Set<string>();
  for (let t of tokens(s)) {
    t = collapseRepeats(t).replace(/^[,.\-·|/]+/, '');
    // 통째로 홍보어("엄선곡물")면 아래에서 빠진다. 홍보어 접두 합성어("엄선찹쌀")는 원본에 그대로 있지 않으면 접두만 뗀다.
    let stripped = false;
    if (!PROMO.has(t.replace(/[,.]+$/, '')) && PROMO_PREFIX.test(t) && !inSource(t.replace(/[,.]+$/, ''))) {
      t = t.replace(PROMO_PREFIX, '');
      stripped = true;
    }
    const bare = t.replace(/[,.\-·|/]+$/g, '');
    if (!bare) continue;
    const keep = inSource(bare);
    // 카테고리 경로 조각("나물/잎줄기채소", "수산물/건어물") — 슬래시 포함 분류어
    if (!keep && bare.includes('/') && (catSegs.has(bare) || [...catSegs].some((c) => c.includes('/') && c === bare) || bare.split('/').every((p) => catSegs.has(p) || GENERIC_CAT.has(p)))) continue;
    if (!keep && (catSegs.has(bare) && GENERIC_CAT.has(bare))) continue;
    if (!keep && GENERIC_CAT.has(bare)) continue;
    if (!keep && PROMO.has(bare)) continue;
    if (!keep && META.has(bare)) continue;
    const k = norm(bare);
    if (seen.has(k)) continue;           // 같은 단어 두 번
    // 접두를 떼고 남은 조각("잡곡")이 이미 다른 단어("국산잡곡")에 들어 있으면 군더더기다.
    if (stripped && out.some((o) => norm(o).includes(k))) continue;
    seen.add(k);
    out.push(t);   // "5kg," 처럼 표준 표기의 쉼표는 유지(끝 쉼표만 아래에서 정리)
  }
  let r = out.join(' ').replace(/\s+,/g, ',').replace(/[,·|/\-\s]+$/g, '').trim();
  // 다 지워져 버리면(극단) 원래 이름을 그대로 돌려준다 — 빈 이름보다 낫다.
  if (r.length < 4) r = String(name).trim();
  return r;
}
