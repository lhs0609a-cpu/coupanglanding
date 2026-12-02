'use client';

import { memo, useState, useEffect } from 'react';
import {
  CheckCircle2, AlertTriangle, XCircle, Pencil, ChevronDown, ExternalLink, Ban, Search,
} from 'lucide-react';
import type { EditableProduct } from './types';
import type { StockStatus } from './useStockCheck';
import type { OptionPreviewResult } from '@/app/api/megaload/products/option-preview/route';
import { missingOptions, optionState, missingRequired } from './useOptionPreviews';

// Shared grid template (matches BulkProductTable header)
export const GRID_TEMPLATE = '44px 40px 56px 1fr 88px 72px 210px 168px 48px 36px';

const STOCK_BADGE: Record<StockStatus, { bg: string; text: string; label: string } | null> = {
  in_stock: { bg: 'bg-green-100', text: 'text-green-700', label: '판매중' },
  sold_out: { bg: 'bg-red-100', text: 'text-red-700', label: '품절' },
  removed: { bg: 'bg-gray-200', text: 'text-gray-600', label: '삭제' },
  unknown: { bg: 'bg-yellow-100', text: 'text-yellow-700', label: '?' },
  error: null, // 에러는 표시 안함
};

interface BulkProductRowProps {
  product: EditableProduct;
  style: React.CSSProperties; // from react-window
  isSelected?: boolean; // row selected for detail panel
  thumbnailUrl: string | null;
  stockStatus?: StockStatus;
  /** 등록 서버와 같은 계산의 구매옵션 미리보기 — 목록에서 바로 보여 준다 */
  optionInfo?: OptionPreviewResult;
  onLoadThumbnail: (uid: string) => void;
  onToggle: (uid: string) => void;
  onUpdate: (uid: string, field: string, value: string | number) => void;
  onCategoryClick: (uid: string) => void;
  onRowClick: (uid: string) => void;
  onPrewarmProduct?: (uid: string) => void;
  onPrewarmCancel?: (uid: string) => void;
}

const BulkProductRow = memo(function BulkProductRow({
  product: p,
  style,
  isSelected,
  thumbnailUrl,
  stockStatus,
  optionInfo,
  onLoadThumbnail,
  onToggle,
  onUpdate,
  onCategoryClick,
  onRowClick,
  onPrewarmProduct,
  onPrewarmCancel,
}: BulkProductRowProps) {
  const [thumbLoaded, setThumbLoaded] = useState(false);

  useEffect(() => {
    if (!thumbnailUrl) {
      onLoadThumbnail(p.uid);
    }
  }, [thumbnailUrl, p.uid, onLoadThumbnail]);

  const fieldHasError = (field: string) =>
    p.validationErrors?.some((e) => e.field === field) || false;
  const fieldHasWarning = (field: string) =>
    p.validationWarnings?.some((w) => w.field === field) || false;

  const fieldBorderClass = (field: string, base: string) => {
    if (fieldHasError(field)) return base.replace('border-transparent', 'border-red-400');
    if (fieldHasWarning(field)) return base.replace('border-transparent', 'border-orange-300');
    return base;
  };

  const allIssues = [...(p.validationErrors || []), ...(p.validationWarnings || [])];
  const tooltipText = allIssues.map((i) => `${i.severity === 'error' ? '[오류]' : '[경고]'} ${i.message}`).join('\n');

  const mainImgCount = p.scannedMainImages?.length ?? p.mainImageCount;
  const detailImgCount = p.scannedDetailImages?.length ?? p.detailImageCount;

  return (
    <div
      style={{ ...style, gridTemplateColumns: GRID_TEMPLATE }}
      className={`grid items-center border-b border-gray-100 text-sm cursor-pointer transition-colors ${
        !p.selected ? 'opacity-50 border-l-2 border-l-red-300' : ''
      } ${p.validationStatus === 'error' && p.selected ? 'bg-red-50/50' : ''} ${
        isSelected ? 'bg-blue-50 ring-1 ring-blue-300' : 'hover:bg-gray-50'
      }`}
      onMouseEnter={onPrewarmProduct ? () => onPrewarmProduct(p.uid) : undefined}
      onMouseLeave={onPrewarmCancel ? () => onPrewarmCancel(p.uid) : undefined}
      onClick={(e) => {
        // Don't trigger row click for input/button/checkbox/anchor interactions
        if ((e.target as HTMLElement).closest('input, button, a')) return;
        onRowClick(p.uid);
      }}
      role="row"
    >
      {/* Checkbox + validation */}
      <div className="px-2 flex items-center gap-1">
        <input
          type="checkbox"
          checked={p.selected}
          onChange={() => onToggle(p.uid)}
          className="rounded border-gray-300"
          onClick={(e) => e.stopPropagation()}
        />
        {p.validationStatus && (
          <span title={tooltipText} className="cursor-help">
            {p.validationStatus === 'ready' && <CheckCircle2 className="w-3.5 h-3.5 text-green-500" />}
            {p.validationStatus === 'warning' && <AlertTriangle className="w-3.5 h-3.5 text-orange-500" />}
            {p.validationStatus === 'error' && <XCircle className="w-3.5 h-3.5 text-red-500" />}
          </span>
        )}
      </div>

      {/* Thumbnail */}
      <div className="px-1 flex items-center justify-center">
        {thumbnailUrl ? (
          <img
            src={thumbnailUrl}
            alt=""
            width={36}
            height={36}
            className={`w-9 h-9 rounded object-cover bg-gray-100 transition-opacity ${thumbLoaded ? 'opacity-100' : 'opacity-0'}`}
            onLoad={() => setThumbLoaded(true)}
            loading="lazy"
            decoding="async"
          />
        ) : (
          <div className="w-9 h-9 rounded bg-gray-100 flex items-center justify-center text-[10px] text-gray-400">
            {mainImgCount || 0}
          </div>
        )}
      </div>

      {/* Code — clickable source link + stock badge */}
      <div className="px-2 text-xs font-mono truncate">
        <a
          href={p.sourceUrl || `https://search.shopping.naver.com/catalog/${p.productCode}`}
          target="_blank"
          // noreferrer 제거: 네이버/쿠팡 안티봇이 Referer 없는 deep-link 접근을
          // 봇 의심 → CAPTCHA/IP rate-limit 트리거. origin (우리 사이트) 만 전송하면
          // 정상 사용자 흐름으로 인식.
          rel="noopener"
          referrerPolicy="strict-origin-when-cross-origin"
          className="inline-flex items-center gap-0.5 text-gray-500 hover:text-blue-600 transition"
          title="원본 상품 보기"
          onClick={(e) => e.stopPropagation()}
        >
          {p.productCode}
          <ExternalLink className="w-2.5 h-2.5 shrink-0" />
        </a>
        {/* 구글 검색 우회 — 직접 deep-link가 캡차/IP차단 걸렸을 때 사용.
            Referer=google.com 이라 네이버/쿠팡이 "정상 외부 유입" 으로 인식해 캡차 회피 확률 높음. */}
        <a
          href={`https://www.google.com/search?q=${encodeURIComponent(p.name || p.productCode)}`}
          target="_blank"
          rel="noopener"
          className="ml-1 inline-flex items-center text-gray-400 hover:text-emerald-600 transition"
          title="구글 검색으로 우회 (캡차/IP차단 회피)"
          onClick={(e) => e.stopPropagation()}
        >
          <Search className="w-2.5 h-2.5 shrink-0" />
        </a>
        {stockStatus && STOCK_BADGE[stockStatus] && (
          <span className={`ml-1 px-1 py-px rounded text-[9px] font-medium ${STOCK_BADGE[stockStatus]!.bg} ${STOCK_BADGE[stockStatus]!.text}`}>
            {STOCK_BADGE[stockStatus]!.label}
          </span>
        )}
      </div>

      {/* Name — 옆 버튼으로 바로 검수 패널(상세페이지 수정 포함)을 연다 */}
      <div className="px-2 min-w-0 flex items-center gap-1">
        <input
          type="text"
          value={p.editedName}
          onChange={(e) => onUpdate(p.uid, 'editedName', e.target.value)}
          title={fieldHasError('name') ? p.validationErrors?.find((e) => e.field === 'name')?.message : undefined}
          className={fieldBorderClass('name', `flex-1 min-w-0 px-1.5 py-0.5 border border-transparent hover:border-gray-300 focus:border-[#E31837] rounded text-sm text-gray-900 focus:ring-1 focus:ring-[#E31837] outline-none transition truncate${!p.selected ? ' line-through text-gray-400' : ''}`)}
          onClick={(e) => e.stopPropagation()}
        />
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); onRowClick(p.uid); }}
          className="shrink-0 rounded border border-blue-300 bg-blue-50 px-1.5 py-0.5 text-[11px] font-semibold text-blue-800 hover:bg-blue-100"
          title="검수 패널 열기 (상세페이지 수정·원본 옵션 확인)"
        >
          ✏ 수정
        </button>
      </div>

      {/* Source price */}
      <div className="px-2 text-sm text-gray-700 text-right tabular-nums">
        {p.sourcePrice.toLocaleString()}
      </div>

      {/* Selling price */}
      <div className="px-2">
        <input
          type="number"
          value={p.editedSellingPrice}
          onChange={(e) => onUpdate(p.uid, 'editedSellingPrice', Number(e.target.value))}
          title={fieldHasError('sellingPrice') ? p.validationErrors?.find((e) => e.field === 'sellingPrice')?.message : undefined}
          className={fieldBorderClass('sellingPrice', "w-full px-1.5 py-0.5 border border-transparent hover:border-gray-300 focus:border-[#E31837] rounded text-sm text-[#E31837] font-medium text-right tabular-nums focus:ring-1 focus:ring-[#E31837] outline-none transition")}
          onClick={(e) => e.stopPropagation()}
        />
      </div>

      {/* 필수값 — 쿠팡이 요구하는 것 중 **빠진 것 전부**를 이 칸 하나에. 다 채우면 확정값이 보인다. */}
      <div className="px-2 min-w-0" onClick={(e) => e.stopPropagation()}>
        <RequiredCell p={p} op={optionInfo} onUpdate={onUpdate} />
      </div>

      {/* Category */}
      <div className="px-2">
        <button
          onClick={(e) => { e.stopPropagation(); onCategoryClick(p.uid); }}
          className="w-full text-left flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-gray-100 transition group"
        >
          {p.editedCategoryCode ? (
            <>
              <span className="text-xs text-gray-700 truncate flex-1">{p.editedCategoryName}</span>
              {p.categoryConfidence > 0 && (
                <span className={`text-[10px] px-1 py-0.5 rounded shrink-0 ${
                  p.categoryConfidence >= 0.8 ? 'bg-green-100 text-green-600' :
                  p.categoryConfidence >= 0.5 ? 'bg-yellow-100 text-yellow-600' :
                  'bg-gray-100 text-gray-400'
                }`}>
                  {Math.round(p.categoryConfidence * 100)}%
                </span>
              )}
              <Pencil className="w-3 h-3 text-gray-300 group-hover:text-gray-500 shrink-0" />
            </>
          ) : (
            <>
              <span className="text-xs text-gray-400">카테고리 선택</span>
              <ChevronDown className="w-3 h-3 text-gray-300 shrink-0" />
            </>
          )}
        </button>
      </div>

      {/* Image counts + diversity badge */}
      <div className="px-2 flex items-center justify-center gap-1.5 text-[10px] text-gray-400">
        <span title="대표">{mainImgCount}</span>
        <span>/</span>
        <span title="상세">{detailImgCount}</span>
        {(() => {
          const meta = p.detailImageSelectionMeta;
          const detailCount = p.editedDetailImageOrder?.length ?? detailImgCount;
          // 빨강: 이미지 3장 미만 또는 워터마크 감지
          const hasWatermark = meta?.watermarkScores?.some(w => w.score >= 0.5);
          if (detailCount < 3 || hasWatermark) {
            return <span className="w-2 h-2 rounded-full bg-red-500 shrink-0" title={hasWatermark ? '워터마크 감지 — 수동 확인 필요' : '이미지 3장 미만 — 수동 확인 필요'} />;
          }
          if (!meta) return null;
          const uniqueTypes = new Set(meta.imageTypes.filter(t => t !== 'unknown')).size;
          // 초록: diversityScore >= 70 + 유형 3종+
          if (meta.diversityScore >= 70 && uniqueTypes >= 3) {
            return <span className="w-2 h-2 rounded-full bg-green-500 shrink-0" title={`자동 선택 완료 (다양성 ${meta.diversityScore}%, ${uniqueTypes}유형)`} />;
          }
          // 노랑: diversityScore 40~70 또는 유형 2종 이하
          return <span className="w-2 h-2 rounded-full bg-yellow-500 shrink-0" title={`검토 권장 (다양성 ${meta.diversityScore}%, ${uniqueTypes}유형)`} />;
        })()}
      </div>

      {/* Skip (exclude) button */}
      <div className="flex items-center justify-center">
        <button
          onClick={(e) => { e.stopPropagation(); onToggle(p.uid); }}
          title={p.selected ? '등록에서 제외' : '등록에 포함'}
          className={`p-1 rounded transition ${
            p.selected
              ? 'text-gray-300 hover:text-red-500 hover:bg-red-50'
              : 'text-red-500 bg-red-50 hover:bg-red-100'
          }`}
        >
          <Ban className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
});

/** 줄 안의 필수옵션 입력칸 — 입력 중엔 로컬, Enter/blur 에서만 커밋(목록 전체 리렌더 방지). */
function InlineOptionInput({ name, placeholder, onCommit }: { name: string; placeholder: string; onCommit: (v: string) => void }) {
  const [v, setV] = useState('');
  return (
    <input
      value={v}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => { if (v.trim()) onCommit(v.trim()); }}
      onKeyDown={(e) => { if (e.key === 'Enter' && v.trim()) { onCommit(v.trim()); (e.target as HTMLInputElement).blur(); } }}
      placeholder={placeholder}
      title={`${name} — 원본에서 하나로 정할 수 없어 직접 입력이 필요합니다. 입력 안 하면 이 상품은 등록에서 빠집니다.`}
      className="w-full px-1.5 py-0.5 text-[11px] border border-red-400 bg-red-50 rounded focus:ring-1 focus:ring-red-400 outline-none"
    />
  );
}

/**
 * 필수값 칸: 빠진 게 있으면 **전부** 빨간 칩으로(구매옵션은 그 자리에서 입력), 없으면 확정값 요약.
 * 경고·권장은 넣지 않는다 — 여기 보이는 건 "이게 없으면 쿠팡이 거절한다"는 것뿐이다.
 */
function RequiredCell({ p, op, onUpdate }: { p: EditableProduct; op?: OptionPreviewResult; onUpdate: (uid: string, field: string, value: string | number) => void }) {
  const miss = missingRequired(p, op);
  if (miss.length === 0) return <OptionCell p={p} op={op} onUpdate={onUpdate} />;
  const fields = miss.filter((m) => m.kind === 'field');
  const opts = miss.filter((m) => m.kind === 'option');
  const commit = (nm: string) => (v: string) =>
    onUpdate(p.uid, 'editedBuyOptionValues', { ...(p.editedBuyOptionValues || {}), [nm]: v } as unknown as string);
  return (
    <div className="leading-tight space-y-0.5" title={'빠진 필수값: ' + miss.map((m) => m.label).join(', ')}>
      <div className="flex flex-wrap gap-0.5">
        <span className="text-[10px] font-bold text-red-600 mr-0.5">필수 {miss.length}개 빠짐</span>
        {fields.map((m) => (
          <span key={m.key} className="text-[9px] px-1 rounded bg-red-100 text-red-700">{m.label}</span>
        ))}
      </div>
      {opts.length > 0 && (
        <div className="flex gap-0.5">
          {opts.slice(0, 2).map((m) => (
            <InlineOptionInput key={m.key} name={m.label}
              placeholder={`${m.label.replace(/^개당\s*/, '')} ${/중량|무게/.test(m.label) ? '예: 500g' : /용량/.test(m.label) ? '예: 500ml' : /캡슐|정/.test(m.label) ? '예: 60정' : ''}`.trim()}
              onCommit={commit(m.label)} />
          ))}
          {opts.length > 2 && <span className="text-[9px] text-red-600 self-center shrink-0">+{opts.length - 2}(상세)</span>}
        </div>
      )}
    </div>
  );
}

function OptionCell({ p, op, onUpdate }: { p: EditableProduct; op?: OptionPreviewResult; onUpdate: (uid: string, field: string, value: string | number) => void }) {
  const state = optionState(p, op);
  if (state === 'none') return <span className="text-[11px] text-gray-300">카테고리 먼저</span>;
  if (state === 'loading') return <span className="text-[11px] text-gray-400">옵션 확인 중…</span>;
  if (state === 'variants') {
    const vs = op!.variants!;
    return (
      <div className="leading-tight" title={vs.map((v) => `${v.optionName} → ${v.values}`).join('\n')}>
        <span className="text-[11px] font-semibold text-emerald-700">옵션별 {vs.length}개 등록</span>
        <p className="text-[10px] text-emerald-800 truncate">{vs.map((v) => v.values.match(/\d[\d.]*\s*(?:kg|g|ml|l|개|매|정|포|봉)/i)?.[0] || v.optionName).join(' / ')}</p>
      </div>
    );
  }
  if (state === 'need') {
    const miss = missingOptions(p, op);
    const nm = miss[0];
    const commit = (v: string) => onUpdate(p.uid, 'editedBuyOptionValues', { ...(p.editedBuyOptionValues || {}), [nm]: v } as unknown as string);
    return (
      <div className="leading-tight">
        <span className="text-[10px] font-semibold text-red-600">{nm} 입력 필요{miss.length > 1 ? ` 외 ${miss.length - 1}` : ''}</span>
        <InlineOptionInput name={nm} placeholder={/중량|무게/.test(nm) ? '예: 500g' : /용량/.test(nm) ? '예: 500ml' : '실제 값'} onCommit={commit} />
      </div>
    );
  }
  // ok — 최종 값(사람이 넣은 값 우선) 표시
  const vals = (op!.buyOptions || []).map((b) => {
    const user = (p.editedBuyOptionValues?.[b.name] || '').trim();
    return `${b.name.replace(/^개당\s*/, '')} ${user || `${b.value}${b.unit || ''}`}`;
  });
  const fromSource = (op!.sourceFilled?.length ?? 0) > 0;
  return (
    <div className="leading-tight" title={vals.join('\n')}>
      <span className="text-[11px] text-emerald-700 font-medium">자동 확정{fromSource && <span className="ml-1 text-[9px] px-1 rounded bg-emerald-100">원본</span>}</span>
      <p className="text-[10px] text-gray-700 truncate">{vals.join(' · ') || '필수옵션 없음'}</p>
    </div>
  );
}

export default BulkProductRow;
