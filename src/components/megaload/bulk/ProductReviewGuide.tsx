'use client';

import { CheckCircle2, Circle, ExternalLink, MapPin } from 'lucide-react';

/**
 * 상품 검수 안내(퀘스트형). 빠진 곳으로 포인터를 옮기고, 무엇을 어떻게 고칠지 한 줄씩 적는다.
 * 실제 입력은 아래 섹션에서 하고, 이 카드는 이동·원본 열기 버튼만 제공한다.
 */
export interface ProductReviewGuideProps {
  productCode: string;
  sourceUrl?: string;
  missingAttrs: number;
  missingNotices: number;
  missingBuyOpts: number;
  onOpenDetailTab?: () => void;
  /** 네이버 원본 옵션 문자열 — 원본 페이지를 안 열어도 여기서 바로 보인다 */
  originalOptions?: string[];
}

function openOriginalBeside(url: string) {
  const w = Math.round(window.screen.availWidth / 2);
  window.open(url, 'naver-original', `left=0,top=0,width=${w},height=${window.screen.availHeight}`);
}

function jumpTo(id: string, focus = false) {
  const el = document.getElementById(id);
  if (!el) return;
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  if (focus) {
    const input = el.querySelector('input, textarea, select') as HTMLElement | null;
    setTimeout(() => input?.focus(), 350);
  }
}

interface Step {
  key: string;
  title: string;
  done: boolean;
  what: string;
  action: { label: string; run: () => void } | null;
  secondary?: { label: string; run: () => void };
}

export default function ProductReviewGuide({
  productCode, sourceUrl, missingAttrs, missingNotices, missingBuyOpts, onOpenDetailTab, originalOptions = [],
}: ProductReviewGuideProps) {
  const missingTotal = missingAttrs + missingNotices + missingBuyOpts;
  const originalUrl = sourceUrl || `https://search.shopping.naver.com/catalog/${productCode}`;
  const step1Done = missingTotal === 0;

  const steps: Step[] = [
    {
      key: 'req',
      title: '빨간 칸 채우기',
      done: step1Done,
      what: step1Done
        ? '필수값을 모두 채웠어요.'
        : `빨간 칸 ${missingTotal}개가 남았어요. 숫자·글자만 넣으면 칸이 자동으로 사라집니다. 예) 개당 용량 → 500 (ml 단위 숫자만)`,
      action: step1Done ? null : { label: '빨간 칸으로 이동', run: () => jumpTo('pd-required', true) },
    },
    {
      key: 'orig',
      title: '원본 옵션과 대조',
      done: false,
      what: '원본 옵션(예: 300g / 150g)과 위 옵션값이 같은지 보세요. 다르면 그 값으로 고치세요. 원본 페이지를 왼쪽 창으로 띄우면 나란히 볼 수 있습니다.',
      action: { label: '원본 페이지 옆에 띄우기', run: () => openOriginalBeside(originalUrl) },
      secondary: { label: '원본 옵션 보기', run: () => jumpTo('pd-original') },
    },
    {
      key: 'detail',
      title: '상세페이지 고치기',
      done: false,
      what: '상세페이지 내용(이미지 순서·삭제, 상세 설명)은 [상세페이지] 탭에서 고칩니다. 바꾼 내용은 자동으로 임시저장됩니다.',
      action: onOpenDetailTab ? { label: '상세페이지 탭 열기', run: onOpenDetailTab } : null,
    },
    {
      key: 'ready',
      title: '등록 준비 확인',
      done: false,
      what: '위 "등록 준비 상태"의 칸이 전부 초록이면 등록할 수 있어요. 빨간 칸이 하나라도 있으면 1단계로 돌아가세요.',
      action: null,
    },
  ];

  // 지금 해야 할 첫 단계 = 포인터가 가는 곳
  const currentKey = steps.find((s) => !s.done)?.key;
  const doneCount = steps.filter((s) => s.done).length;

  return (
    <div className="rounded-xl border-2 border-[#E31837]/40 bg-white p-3 mb-3 space-y-2">
      <div className="flex items-center justify-between">
        <p className="text-sm font-bold text-gray-900">검수 순서 안내</p>
        <p className="text-xs font-semibold text-gray-600">{doneCount}/{steps.length} 완료</p>
      </div>
      <ol className="space-y-2">
        {steps.map((s, i) => {
          const isCurrent = s.key === currentKey;
          return (
            <li
              key={s.key}
              className={`rounded-lg border p-2.5 ${
                s.done ? 'border-green-300 bg-green-50'
                  : isCurrent ? 'border-[#E31837] bg-red-50 ring-2 ring-[#E31837]/30'
                  : 'border-gray-200 bg-gray-50'}`}
            >
              <div className="flex items-center gap-2">
                {s.done
                  ? <CheckCircle2 className="h-5 w-5 text-green-600 shrink-0" />
                  : isCurrent
                    ? <MapPin className="h-5 w-5 text-[#E31837] shrink-0" />
                    : <Circle className="h-5 w-5 text-gray-400 shrink-0" />}
                <p className="text-sm font-bold text-gray-900">{i + 1}. {s.title}</p>
                {isCurrent && <span className="ml-auto rounded bg-[#E31837] px-1.5 py-0.5 text-[11px] font-bold text-white">지금 여기</span>}
              </div>
              <p className="mt-1.5 text-sm leading-relaxed text-gray-800">{s.what}</p>
              {s.key === 'orig' && (
                <div className="mt-2 rounded-md border border-blue-200 bg-white p-2">
                  <p className="text-xs font-semibold text-blue-900 mb-1">원본 옵션 (네이버 수집값)</p>
                  {originalOptions.length > 0 ? (
                    <ul className="space-y-1">
                      {originalOptions.map((o, idx) => (
                        <li key={idx} className="text-sm font-semibold text-gray-900">· {o}</li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-sm text-gray-600">수집된 원본 옵션이 없습니다. 원본 페이지에서 직접 확인하세요.</p>
                  )}
                </div>
              )}
              {(s.action || s.secondary) && (
                <div className="mt-2 flex flex-wrap gap-2">
                  {s.action && (
                    <button type="button" onClick={s.action.run}
                      className="inline-flex items-center gap-1 rounded-lg bg-[#E31837] px-3 py-2 text-sm font-semibold text-white hover:bg-[#c5142f]">
                      {s.key === 'orig' && <ExternalLink className="h-4 w-4" />}
                      {s.action.label}
                    </button>
                  )}
                  {s.secondary && (
                    <button type="button" onClick={s.secondary.run}
                      className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm font-semibold text-gray-800 hover:bg-gray-50">
                      {s.secondary.label}
                    </button>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}
