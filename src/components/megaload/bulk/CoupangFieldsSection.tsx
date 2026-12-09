'use client';

import { useState, useCallback, useMemo, useRef, useEffect } from 'react';
import ProductReviewGuide from './ProductReviewGuide';
import {
  ChevronDown, ChevronRight, FileText, Hash, Tag, Truck,
  Settings2, Loader2, AlertTriangle, Package, Image as ImageIcon,
  DollarSign, Layers, CheckCircle2, Settings, Shuffle, Eye,
  Copy, Pencil, Check, X as XIcon, ShieldCheck,
} from 'lucide-react';
import BulkImageGrid from './BulkImageGrid';
import StockImageSwapModal from './StockImageSwapModal';
import LocalGpuRegenerateModal from './LocalGpuRegenerateModal';
import { STOCK_CATEGORY_MAP } from '@/lib/megaload/data/stock-image-categories';
import { shuffleWithSeed, type PreventionConfig } from '@/lib/megaload/services/item-winner-prevention';
import { detectAllWeights, isAgriProduct, resolveAgriWeight, rewriteDisplayNameForPickedWeight } from './option-candidates';
import type { PayloadPreviewData } from './PayloadPreviewPanel';
import type { EditableProduct } from './types';
import type { AttributeMeta } from '@/lib/megaload/services/coupang-product-builder';
import { focusNextField } from '../focusNextField';


interface ImageItem {
  id: string;
  url: string;
  autoExcludeReason?: 'hard_filter' | 'low_score' | 'color_outlier' | 'unrelated_to_main' | 'duplicate' | 'text_banner' | 'empty_image';
}

interface CoupangFieldsSectionProps {
  product: EditableProduct;
  previewData: PayloadPreviewData | null;
  previewLoading: boolean;
  previewError: string;
  onUpdate: (uid: string, field: string, value: string | number | boolean | string[] | number[] | Record<string, string>) => void;
  onCategoryClick: (uid: string) => void;
  imageItems: ImageItem[];
  onImageReorder: (newOrder: ImageItem[]) => void;
  onImageRemove: (id: string) => void;
  onImageToggleAutoExclude?: (id: string) => void;
  preventionConfig?: PreventionConfig;
  titleGenProgress?: { done: number; total: number } | null;
  onSwapStockImage?: (uid: string, imageIndex: number, newCdnUrl: string) => void;
  /** 동일 카테고리 선택 상품 전체에 attribute 값 일괄 적용 */
  onBulkApplyAttribute?: (attrName: string, value: string, categoryCode: string) => number;
  /** 카테고리 속성/옵션 메타 — 필수 구매옵션 영역 렌더에 사용 */
  attributeMeta?: AttributeMeta[];
  /** 검수 안내 카드에서 [상세페이지] 탭으로 옮기기 */
  onOpenDetailTab?: () => void;
}

/** 네이버 원본 고시정보(중첩 JSON 문자열 포함)를 "항목: 값" 행으로 펼친다. 메타 키는 뺀다. */
function noticeRows(notice: unknown): Array<{ label: string; value: string }> {
  const out: Array<{ label: string; value: string }> = [];
  const SKIP = new Set(['productNo', 'productInfoProvidedNoticeType']);
  const walk = (node: unknown, path: string[]) => {
    if (node == null) return;
    if (typeof node === 'string') {
      const t = node.trim();
      if ((t.startsWith('{') || t.startsWith('[')) && path.length >= 0) {
        try { walk(JSON.parse(t), path); return; } catch { /* not JSON */ }
      }
      if (t) out.push({ label: path.slice(-2).join(' › ') || '고시정보', value: t });
      return;
    }
    if (typeof node === 'number' || typeof node === 'boolean') {
      out.push({ label: path.slice(-2).join(' › ') || '고시정보', value: String(node) });
      return;
    }
    if (Array.isArray(node)) { node.forEach((v) => walk(v, path)); return; }
    if (typeof node === 'object') {
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (SKIP.has(k)) continue;
        walk(v, [...path, k]);
      }
    }
  };
  walk(notice, []);
  return out;
}

const AGRI_WEIGHT = '농산물 중량';

/** 맨 위 "필수 입력" 블록이 전담하는 항목인가 — namesKey 는 필수 구매옵션명 배열의 JSON */
const topHandled = (namesKey: string, name: string) =>
  name === AGRI_WEIGHT || (JSON.parse(namesKey) as string[]).includes(name);

/** 순수 수량/개수 옵션 — 원본에 개수 표기가 없으면 1개로 봐도 되는 항목 (option-preview.ts isCountLikeOption 과 같은 규칙) */
const isCountLikeName = (name: string) => /수량|개수|갯수|입수/.test(name) && !/중량|용량|무게|부피/.test(name);

/**
 * 추출기 경고에서 "억지 기본값/추출 실패" 필수옵션명을 뽑는다 (option-preview.ts placeholderOptionNames 와 같은 규칙).
 * 예: `'개당 중량' → 기본값 "1g" 사용`, `필수 옵션 '개당 중량' 값을 추출할 수 없습니다.`
 */
function forcedDefaultNames(warnings: string[]): Set<string> {
  const names = new Set<string>();
  for (const w of warnings) {
    if (!/기본값|추출할 수 없/.test(w) || /^택1 필수 옵션/.test(w)) continue;
    for (const m of w.matchAll(/'([^']+)'/g)) {
      for (const nm of m[1].split('/')) {
        const t = nm.trim();
        if (t && !isCountLikeName(t)) names.add(t);
      }
    }
  }
  return names;
}

/** 택1(하나만 채우면 되는) 구매옵션 묶음 — 쿠팡 groupNumber 우선, 없으면 추출기 경고의 'A/B' 목록으로 판단 */
function choiceGroupsOf(opts: AttributeMeta[], warnings: string[]): string[][] {
  const groups: string[][] = [];
  const byGroup = new Map<string, string[]>();
  for (const a of opts) {
    if (!a.groupNumber || a.groupNumber === 'NONE') continue;
    byGroup.set(a.groupNumber, [...(byGroup.get(a.groupNumber) || []), a.attributeTypeName]);
  }
  for (const names of byGroup.values()) if (names.length > 1) groups.push(names);
  const known = new Set(opts.map((a) => a.attributeTypeName));
  for (const w of warnings) {
    const m = w.match(/^택1 필수 옵션 '([^']+)'/);
    if (!m) continue;
    const names = m[1].split('/').map((s) => s.trim()).filter((n) => known.has(n) && !groups.some((g) => g.includes(n)));
    if (names.length > 1) groups.push(names);
  }
  return groups;
}

/** 아래 섹션의 빈 필수칸 자리 — 입력칸은 맨 위 "필수 입력" 한 곳에만 있다 */
function GoTopHint() {
  return (
    <button
      type="button"
      onClick={() => {
        const el = document.getElementById('pd-required');
        el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        setTimeout(() => (el?.querySelector('input, select') as HTMLElement | null)?.focus(), 350);
      }}
      className="flex-1 rounded border border-dashed border-red-300 bg-white px-2 py-1 text-left text-xs font-medium text-red-600 hover:bg-red-50"
    >
      ↑ 맨 위 &quot;필수 입력&quot;에서 입력
    </button>
  );
}

/* ─── 인라인 편집형 추출 옵션 태그 ─── */
function EditableExtractedTag({
  name,
  value,
  unit,
  edited,
  onSave,
  onClear,
}: {
  name: string;
  value: string;
  unit?: string;
  edited: boolean;
  onSave: (newValue: string) => void;
  onClear: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (editing) inputRef.current?.select();
  }, [editing]);

  useEffect(() => { setDraft(value); }, [value]);

  const commit = () => {
    const trimmed = draft.trim();
    if (trimmed && trimmed !== value) onSave(trimmed);
    setEditing(false);
  };

  if (editing) {
    return (
      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 bg-yellow-50 border border-yellow-400 rounded text-xs">
        <span className="text-gray-500">{name}:</span>
        <input
          ref={inputRef}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit();
            if (e.key === 'Escape') { setDraft(value); setEditing(false); }
          }}
          onBlur={commit}
          className="w-14 px-1 border border-yellow-300 rounded text-xs text-gray-900 outline-none focus:border-[#E31837]"
        />
        {unit && <span className="text-gray-500">{unit}</span>}
      </span>
    );
  }

  return (
    <span
      onClick={() => setEditing(true)}
      className={`group inline-flex items-center gap-1 px-2 py-1 border rounded text-xs cursor-pointer hover:border-[#E31837] hover:bg-red-50/40 transition ${
        edited ? 'bg-red-50 border-[#E31837]' : 'bg-white border-gray-200'
      }`}
      title="클릭해서 수정"
    >
      <span className="text-gray-500">{name}:</span>
      <span className="font-medium text-gray-800">{value}{unit || ''}</span>
      {edited ? (
        <button
          onClick={(e) => { e.stopPropagation(); onClear(); }}
          className="ml-0.5 text-gray-400 hover:text-red-500"
          title="원래대로"
        >
          <XIcon className="w-3 h-3" />
        </button>
      ) : (
        <Pencil className="w-2.5 h-2.5 text-gray-300 group-hover:text-gray-500" />
      )}
    </span>
  );
}

/* ─── Required field input styling ─── */
const inputBase = 'w-full px-3 py-2 border rounded-lg text-sm focus:ring-2 focus:ring-[#E31837] focus:border-transparent outline-none';
const inputNormal = `${inputBase} border-gray-200`;
const inputRequired = (isEmpty: boolean) =>
  isEmpty
    ? `${inputBase} border-red-300 bg-red-50`
    : `${inputBase} border-gray-200`;

const selectBase = 'px-3 py-2 border rounded-lg text-sm focus:ring-2 focus:ring-[#E31837] focus:border-transparent outline-none';

function RequiredLabel({ children, empty }: { children: React.ReactNode; empty?: boolean }) {
  return (
    <label className={`block text-xs font-medium mb-1 ${empty ? 'text-red-600' : 'text-gray-500'}`}>
      {children}<span className="text-red-500 ml-0.5">*</span>
    </label>
  );
}

function OptionalLabel({ children }: { children: React.ReactNode }) {
  return <label className="block text-xs font-medium text-gray-500 mb-1">{children}</label>;
}

function ReadonlyField({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <OptionalLabel>{label}</OptionalLabel>
      <div className="px-3 py-2 bg-gray-50 rounded-lg text-sm text-gray-700">{value || '-'}</div>
    </div>
  );
}

function Step1Field({ label, value }: { label: string; value?: string }) {
  return (
    <div className="flex items-center gap-2 text-xs">
      <span className="text-gray-500 w-28 shrink-0">{label}</span>
      <span className="flex-1 px-2 py-1.5 bg-gray-100 rounded text-gray-500 text-xs">
        {value || <span className="inline-flex items-center gap-1"><Settings className="w-3 h-3" /> Step 1에서 설정</span>}
      </span>
    </div>
  );
}

/* ─── 중량/용량 옵션값 인라인 편집 ───
   상품명에서 추출된 중량을 "항상" 편집 가능하게 노출(옵션/아이템 섹션).
   기존엔 농산물이거나 중량 후보 2개+일 때만 떠서, 100g 같은 단일 중량 일반상품은
   수정 컨트롤이 아예 없었음 → 사용자가 옵션 수정 불가. draft 로컬상태로 편집 중 깜빡임 방지. */
/** 원본 옵션 한 줄 — "옵션명 (+8,900원)" / "(품절)". 추가금·재고 숫자를 이름 앞에 늘어놓지 않는다(예전엔 "0 · 993 · 데코용…"). */
function originalOptionText(option: unknown): string {
  if (typeof option === 'string') return option;
  if (!option || typeof option !== 'object') return '';
  const o = option as Record<string, unknown>;
  const name = typeof o.optionName === 'string' ? o.optionName.trim()
    : Object.values(o).filter((v): v is string => typeof v === 'string').join(' ');
  if (!name) return '';
  const price = typeof o.price === 'number' ? o.price : Number(o.price);
  const add = Number.isFinite(price) && price !== 0 ? ` (${price > 0 ? '+' : ''}${price.toLocaleString()}원)` : '';
  return `${name}${add}${o.soldOut === true ? ' (품절)' : ''}`;
}

function WeightOptionField({
  product,
  onUpdate,
}: {
  product: EditableProduct;
  onUpdate: (uid: string, field: string, value: string | number | boolean | string[] | number[] | Record<string, string>) => void;
}) {
  const isAgri = isAgriProduct(product.editedCategoryName);
  const chips = Array.from(new Set([
    ...detectAllWeights(product.editedDisplayProductName || product.name),
    ...detectAllWeights(product.name),
  ]));
  const picked = product.editedAgriWeight ?? '';
  const resolved = resolveAgriWeight(product.editedDisplayProductName, product.name, picked);
  const effective = picked || resolved || '';
  const [draft, setDraft] = useState(effective);
  useEffect(() => { setDraft(effective); }, [effective]);

  // 농산물이거나 상품명에 중량이 1개라도 있으면 항상 편집 노출
  if (!isAgri && chips.length < 1) return null;

  const ambiguousMulti = chips.length >= 2 && !picked;
  const unresolved = (isAgri && !resolved) || ambiguousMulti;

  const commit = (w: string) => {
    const v = w.trim();
    if (!v || v === effective) return;
    onUpdate(product.uid, 'editedAgriWeight', v);
    const base = product.editedDisplayProductName ?? '';
    if (base) {
      const rewritten = rewriteDisplayNameForPickedWeight(base, v);
      if (rewritten !== base) {
        onUpdate(product.uid, 'editedDisplayProductName', rewritten);
        onUpdate(product.uid, 'autoGeneratedDisplayName', rewritten);
      }
    }
  };

  return (
    <div className={unresolved ? 'border-l-2 border-l-red-400 pl-3' : ''}>
      {isAgri
        ? <RequiredLabel empty={unresolved}>중량/용량 (옵션값) (필수)</RequiredLabel>
        : <OptionalLabel>중량/용량 (옵션값)</OptionalLabel>}
      <input
        type="text"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
        onBlur={() => commit(draft)}
        className={inputRequired(unresolved)}
        placeholder="예: 100g, 500g, 5kg"
      />
      {chips.length > 0 && (
        <div className="flex flex-wrap gap-1 mt-1">
          {chips.map((c) => (
            <button
              key={c}
              type="button"
              onClick={() => { setDraft(c); commit(c); }}
              className={`px-2 py-0.5 text-[11px] rounded-full border transition ${
                effective === c
                  ? 'bg-[#E31837] text-white border-[#E31837]'
                  : 'border-gray-300 text-gray-600 hover:bg-gray-50'
              }`}
            >{c}</button>
          ))}
        </div>
      )}
      <p className={`text-[10px] mt-0.5 ${unresolved ? 'text-red-500' : 'text-gray-400'}`}>
        {isAgri && !resolved
          ? '⚠ 중량 미확정 — 쿠팡윙 "옵션 용량 오류" 방지를 위해 실제 중량을 입력/선택하세요 (미입력 시 등록 차단).'
          : ambiguousMulti
            ? `원본에 여러 중량(${chips.join(', ')})이 있습니다. 등록할 중량을 고르세요.`
            : effective
              ? `적용 중량: ${effective} — 수정하면 노출상품명 끝 중량도 자동 반영`
              : '예: 100g / 500g / 5kg'}
      </p>
    </div>
  );
}

/* ─── 필수 구매옵션 단일 필드 ───
   쿠팡 카테고리 정의 필수 buyOption 입력. 텍스트 입력은 draft 로컬상태로 버퍼링하고
   onBlur/Enter 시에만 전역(onUpdate) 커밋한다. 예전엔 onChange마다 곧바로 전역 products를
   갱신 → selectedProduct가 매 글자 새 객체 → 상세 패널/테이블 전체 리렌더 → input 포커스가
   유실되어 "글자 하나 치면 다음 칸으로 넘어가는" 증상이 있었음 (WeightOptionField와 동일 패턴). */
function RequiredBuyOptionField({
  attr,
  value,
  ext,
  override,
  optional,
  onCommit,
}: {
  attr: AttributeMeta;
  value: string;
  ext: { name: string; value: string; unit?: string } | undefined;
  override: string | undefined;
  /** 택1 그룹에서 다른 칸이 채워져 이 칸은 비워도 되는 경우 */
  optional?: boolean;
  onCommit: (v: string) => void;
}) {
  const name = attr.attributeTypeName;
  const unit = attr.basicUnit || '';
  const empty = !value && !optional;
  const allowed = attr.attributeValues?.map((v) => v.attributeValueName) || [];
  const isEnum = allowed.length > 0;

  const [draft, setDraft] = useState(value);
  useEffect(() => { setDraft(value); }, [value]);

  return (
    <div className={empty ? 'border-l-2 border-l-red-400 pl-2' : ''}>
      <div className="flex items-center justify-between mb-0.5">
        {optional
          ? <OptionalLabel>{name}{unit ? ` (${unit})` : ''} · 택1</OptionalLabel>
          : <RequiredLabel empty={empty}>{name}{unit ? ` (${unit})` : ''}</RequiredLabel>}
        {ext && override !== undefined && (
          <button
            type="button"
            onClick={() => onCommit('')}
            className="text-[10px] text-gray-400 hover:text-gray-700"
            title="자동 추출값으로 되돌리기"
          >↺ 자동값</button>
        )}
      </div>
      {isEnum ? (
        <select
          value={value}
          onChange={(e) => onCommit(e.target.value)}
          className={inputRequired(empty)}
        >
          <option value="">선택하세요…</option>
          {allowed.map((v) => <option key={v} value={v}>{v}</option>)}
        </select>
      ) : (
        <input
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              if (draft !== value) onCommit(draft);
              focusNextField(e.currentTarget); // Enter → 다음 옵션칸으로 이동
            }
          }}
          onBlur={() => { if (draft !== value) onCommit(draft); }}
          className={inputRequired(empty)}
          placeholder={unit ? `숫자만 입력 (${unit})` : '값 입력'}
        />
      )}
      {ext && override === undefined && (
        <p className="text-[10px] text-gray-400 mt-0.5">
          자동 추출값: <span className="font-mono">{String(ext.value)}{ext.unit || ''}</span>
        </p>
      )}
    </div>
  );
}

/* ─── CollapsibleSection ─── */
interface CollapsibleSectionProps {
  title: string;
  icon: React.ReactNode;
  defaultOpen?: boolean;
  badge?: string;
  missingCount?: number;
  allComplete?: boolean;
  children: React.ReactNode;
}

function CollapsibleSection({
  title, icon, defaultOpen = false, badge, missingCount, allComplete, children,
}: CollapsibleSectionProps) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="border border-gray-200 rounded-lg overflow-hidden">
      <button
        onClick={() => setOpen(!open)}
        className="w-full flex items-center gap-2 px-3 py-2.5 text-xs font-semibold text-gray-700 hover:bg-gray-50 transition"
      >
        {open ? <ChevronDown className="w-3.5 h-3.5 text-gray-400" /> : <ChevronRight className="w-3.5 h-3.5 text-gray-400" />}
        {icon}
        <span className="flex-1 text-left">{title}</span>
        {missingCount !== undefined && missingCount > 0 && (
          <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-red-100 text-red-600 font-medium">{missingCount}개 미입력</span>
        )}
        {allComplete && <CheckCircle2 className="w-3.5 h-3.5 text-green-500" />}
        {badge && <span className="text-[10px] text-gray-400 font-normal">{badge}</span>}
      </button>
      {open && <div className="px-3 pb-3 space-y-2.5 border-t border-gray-100 pt-2.5">{children}</div>}
    </div>
  );
}

/* ─── Image Section with Prevention Preview ─── */
function ImageSectionWithPreview({
  imageItems, onImageReorder, onImageRemove, onImageToggleAutoExclude, preventionConfig, productCode,
  stockCategoryKey, onSwapStockImage, productUid, productName,
}: {
  imageItems: ImageItem[];
  onImageReorder: (newOrder: ImageItem[]) => void;
  onImageRemove: (id: string) => void;
  onImageToggleAutoExclude?: (id: string) => void;
  preventionConfig?: PreventionConfig;
  productCode: string;
  stockCategoryKey?: string;
  onSwapStockImage?: (uid: string, imageIndex: number, newCdnUrl: string) => void;
  productUid?: string;
  productName?: string;
}) {
  const isShuffleEnabled = preventionConfig?.enabled && preventionConfig?.imageOrderShuffle;

  // 스왑 모달 상태
  const [swapModalOpen, setSwapModalOpen] = useState(false);
  const [swapTargetIndex, setSwapTargetIndex] = useState(0);
  // 로컬 GPU 개별 재생성 모달
  const [regenModalOpen, setRegenModalOpen] = useState(false);
  const [regenTargetIndex, setRegenTargetIndex] = useState(0);

  // 스톡 이미지 카테고리 정보 해석
  const resolvedCategory = useMemo(() => {
    if (stockCategoryKey) {
      const entries = Object.values(STOCK_CATEGORY_MAP);
      const found = entries.find(e => e.key === stockCategoryKey);
      return found ? { key: stockCategoryKey, label: found.label } : null;
    }
    return null;
  }, [stockCategoryKey]);

  const handleImageClick = useCallback((_id: string, index: number) => {
    if (!stockCategoryKey || !onSwapStockImage) return;
    setSwapTargetIndex(index);
    setSwapModalOpen(true);
  }, [stockCategoryKey, onSwapStockImage]);

  const handleSwapSelect = useCallback((cdnUrl: string) => {
    if (onSwapStockImage && productUid) {
      onSwapStockImage(productUid, swapTargetIndex, cdnUrl);
    }
  }, [onSwapStockImage, productUid, swapTargetIndex]);

  // 셀러 A/B/C 시드로 각각 다른 셔플 결과 미리보기
  const shuffledPreviews = useMemo(() => {
    if (imageItems.length <= 1) return [];
    const seeds = ['셀러A', '셀러B', '셀러C'];
    return seeds.map(sellerLabel => {
      const seed = `${sellerLabel}:${productCode}`;
      const shuffled = isShuffleEnabled
        ? shuffleWithSeed(imageItems, seed)
        : [...imageItems];
      return { sellerLabel, images: shuffled };
    });
  }, [isShuffleEnabled, imageItems, productCode]);

  return (
    <CollapsibleSection
      title="대표 이미지"
      icon={<ImageIcon className="w-3.5 h-3.5 text-pink-500" />}
      defaultOpen={true}
      badge={`${imageItems.length}장 / 최대 10장`}
      missingCount={imageItems.length === 0 ? 1 : undefined}
      allComplete={imageItems.length > 0}
    >
      {imageItems.length > 0 ? (
        <>
          <BulkImageGrid
            images={imageItems}
            onReorder={onImageReorder}
            onRemove={onImageRemove}
            onToggleAutoExclude={onImageToggleAutoExclude}
            onSetAsMain={(id) => {
              const idx = imageItems.findIndex(i => i.id === id);
              if (idx <= 0) return;
              const newOrder = [imageItems[idx], ...imageItems.filter((_, i) => i !== idx)];
              onImageReorder(newOrder);
            }}
            onImageClick={stockCategoryKey ? handleImageClick : undefined}
            onRegenerateClick={onSwapStockImage && productUid ? (_id, idx) => { setRegenTargetIndex(idx); setRegenModalOpen(true); } : undefined}
          />

          {/* 스톡 이미지 스왑 모달 */}
          {resolvedCategory && (
            <StockImageSwapModal
              isOpen={swapModalOpen}
              onClose={() => setSwapModalOpen(false)}
              categoryKey={resolvedCategory.key}
              categoryLabel={resolvedCategory.label}
              currentImageUrl={imageItems[swapTargetIndex]?.url || ''}
              onSelect={handleSwapSelect}
            />
          )}

          {/* 로컬 GPU 개별 재생성 모달 — 결과는 대표이미지 새 후보로 추가(원본 보존) */}
          {regenModalOpen && productUid && (
            <LocalGpuRegenerateModal
              isOpen={regenModalOpen}
              onClose={() => setRegenModalOpen(false)}
              sourceImageUrl={imageItems[regenTargetIndex]?.url || ''}
              productCode={productCode}
              productName={productName}
              onApply={(newUrl) => onSwapStockImage?.(productUid, imageItems.length, newUrl)}
            />
          )}

          {/* 업로드 순서 미리보기 — 이미지 2장 이상이면 항상 표시 */}
          {imageItems.length > 1 && (
            <div className={`mt-3 space-y-2.5 p-3 rounded-lg border ${
              isShuffleEnabled ? 'bg-purple-50/50 border-purple-200' : 'bg-blue-50/50 border-blue-200'
            }`}>
              <div className="flex items-center gap-1.5">
                {isShuffleEnabled ? <Shuffle className="w-3.5 h-3.5 text-purple-500" /> : <Eye className="w-3.5 h-3.5 text-blue-500" />}
                <span className={`text-[11px] font-bold ${isShuffleEnabled ? 'text-purple-700' : 'text-blue-700'}`}>
                  {isShuffleEnabled ? '상품 차별화 — 셀러별 업로드 미리보기' : '업로드 순서 미리보기'}
                </span>
              </div>

              {isShuffleEnabled ? (
                <>
                  <div className="text-[10px] text-purple-600">
                    셀러마다 대표이미지 순서가 달라 상품이 차별화됩니다.
                  </div>

                  {shuffledPreviews.map(({ sellerLabel, images }) => (
                      <div key={sellerLabel}>
                        <div className="text-[10px] text-gray-500 mb-1 font-medium">{sellerLabel}</div>
                        <div className="flex gap-1 overflow-x-auto pb-1">
                          {images.map((img, idx) => (
                            <div
                              key={img.id}
                              className={`relative shrink-0 w-12 h-12 rounded overflow-hidden border ${
                                idx === 0 ? 'border-amber-400 ring-2 ring-amber-300' : 'border-gray-200'
                              }`}
                            >
                              <img src={img.url} alt="" width={48} height={48} className="w-full h-full object-cover" loading="lazy" decoding="async" />
                              {idx === 0 && (
                                <div className="absolute bottom-0 left-0 right-0 bg-amber-500 text-white text-[7px] text-center font-bold leading-tight py-px">
                                  대표
                                </div>
                              )}
                              <div className="absolute top-0 right-0 bg-black/50 text-white text-[7px] px-0.5 rounded-bl">
                                {idx + 1}
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    ))}

                  <div className="text-[9px] text-gray-400">
                    * 시뮬레이션입니다. 실제 등록 시 셀러 ID 기반으로 결정됩니다.
                  </div>
                </>
              ) : (
                <>
                  <div className="text-[10px] text-blue-600">
                    현재 순서 그대로 쿠팡에 업로드됩니다. 1번 이미지가 대표이미지입니다.
                  </div>
                  <div className="flex gap-1 overflow-x-auto pb-1">
                    {imageItems.slice(0, 10).map((img, idx) => (
                      <div
                        key={img.id}
                        className={`relative shrink-0 w-12 h-12 rounded overflow-hidden border ${
                          idx === 0 ? 'border-amber-400 ring-2 ring-amber-300' : 'border-gray-200'
                        }`}
                      >
                        <img src={img.url} alt="" width={48} height={48} className="w-full h-full object-cover" loading="lazy" decoding="async" />
                        {idx === 0 && (
                          <div className="absolute bottom-0 left-0 right-0 bg-amber-500 text-white text-[7px] text-center font-bold leading-tight py-px">
                            대표
                          </div>
                        )}
                        <div className="absolute top-0 right-0 bg-black/50 text-white text-[7px] px-0.5 rounded-bl">
                          {idx + 1}
                        </div>
                      </div>
                    ))}
                  </div>
                  <div className="text-[9px] text-amber-600 bg-amber-50 px-2 py-1 rounded">
                    상품 차별화를 활성화하면 셀러마다 다른 순서로 등록되어 고유 상품으로 차별화됩니다.
                  </div>
                </>
              )}
            </div>
          )}
        </>
      ) : (
        <p className="text-xs text-gray-400 py-2">이미지가 없습니다.</p>
      )}
    </CollapsibleSection>
  );
}

/* ─── Quick Summary Card ─── */
interface QuickSummaryItem {
  label: string;
  value: string;
  ok: boolean;
  sectionId: string;
}

function QuickSummaryCard({ items, scrollToSection }: { items: QuickSummaryItem[]; scrollToSection: (id: string) => void }) {
  const readyCount = items.filter(i => i.ok).length;
  const allReady = readyCount === items.length;

  return (
    <div className={`rounded-lg border-2 p-3 mb-3 ${allReady ? 'border-green-300 bg-green-50/50' : 'border-orange-300 bg-orange-50/50'}`}>
      <div className="flex items-center justify-between mb-2">
        <span className="text-xs font-semibold text-gray-700">등록 준비 상태</span>
        <span className={`text-xs font-bold ${allReady ? 'text-green-600' : 'text-orange-600'}`}>
          {readyCount}/{items.length} {allReady ? '✅' : ''}
        </span>
      </div>
      <div className="grid grid-cols-3 gap-2 sm:grid-cols-6">
        {items.map((item) => (
          <button
            key={`${item.sectionId}-${item.label}`}
            onClick={() => scrollToSection(item.sectionId)}
            title={`${item.label}: ${item.value} — 클릭해서 이동`}
            className={`flex flex-col items-center gap-0.5 p-2 rounded-lg border transition cursor-pointer ${
              item.ok
                ? 'border-green-200 bg-white hover:border-green-400'
                : 'border-red-200 bg-red-50 hover:border-red-400'
            }`}
          >
            <span className={`text-sm ${item.ok ? 'text-green-500' : 'text-red-500'}`}>
              {item.ok ? '✅' : '❌'}
            </span>
            <span className="text-[10px] font-medium text-gray-600 leading-tight text-center">{item.label}</span>
            <span
              className={`text-[10px] leading-tight max-w-full whitespace-nowrap overflow-hidden text-ellipsis font-mono ${item.ok ? 'text-gray-700' : 'text-red-600 font-semibold'}`}
            >
              {item.value}
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}

/** 속성 입력 컨트롤 (enum→select / 그 외→input). 상단 '필수 미입력' 블록과 하단 속성 섹션이 공유. */
type AttrLike = {
  name: string;
  required?: boolean;
  dataType?: string;
  attributeValues?: { attributeValueName: string }[];
};
function AttrControl({ attr, value, required, onChange }: {
  attr: AttrLike;
  value: string;
  required: boolean;
  onChange: (v: string) => void;
}) {
  const missing = required && !value;
  const cls = `flex-1 px-2 py-1 border rounded text-xs focus:ring-1 focus:ring-[#E31837] outline-none ${
    missing ? 'border-red-300 bg-red-50' :
    value ? 'border-[#E31837] bg-red-50/30' : 'border-gray-200'
  }`;
  // draft 로컬상태 — 타이핑마다 전역 commit 하면 부모 products 가 새 객체로 바뀌어
  //   리스트(missingRequired/uncertain)에서 빠지며 input 이 리마운트되고, 한글 IME 조합이 끊겨
  //   "상" 이 "ㅅ ㅏ ㅇ" 으로 분해됨. blur/Enter 에만 commit 해 조합 중 리렌더를 차단.
  //   (WeightOptionField/RequiredBuyOptionField 와 동일 패턴)
  const [draft, setDraft] = useState(value);
  useEffect(() => { setDraft(value); }, [value]);
  if (attr.attributeValues && attr.attributeValues.length > 0) {
    // select 는 IME 조합이 없으므로 즉시 commit 유지.
    return (
      <select value={value} onChange={(e) => onChange(e.target.value)} className={cls}>
        <option value="">선택하세요</option>
        {attr.attributeValues.map((av, j) => (
          <option key={j} value={av.attributeValueName}>{av.attributeValueName}</option>
        ))}
      </select>
    );
  }
  return (
    <input
      type={attr.dataType === 'NUMBER' ? 'number' : 'text'}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          if (draft !== value) onChange(draft);
          focusNextField(e.currentTarget); // Enter → 다음 칸으로 이동
        }
      }}
      onBlur={() => { if (draft !== value) onChange(draft); }}
      className={cls}
      placeholder={attr.dataType === 'NUMBER' ? '숫자' : '값 입력'}
    />
  );
}

/* ─── 한글 IME 안전 텍스트 입력 ───
   draft 로컬상태로 버퍼링하고 blur/Enter 에만 commit. 타이핑마다 전역 갱신 시
   부모 리렌더/리마운트로 한글 조합이 끊겨 "상"→"ㅅ ㅏ ㅇ" 분해되는 문제를 차단. */
function DraftTextInput({ value, onCommit, className, placeholder }: {
  value: string;
  onCommit: (v: string) => void;
  className: string;
  placeholder?: string;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => { setDraft(value); }, [value]);
  return (
    <input
      type="text"
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          if (draft !== value) onCommit(draft);
          focusNextField(e.currentTarget);
        }
      }}
      onBlur={() => { if (draft !== value) onCommit(draft); }}
      className={className}
      placeholder={placeholder}
    />
  );
}

/* ─── Main Component ─── */
export default function CoupangFieldsSection({
  product,
  onOpenDetailTab,
  previewData,
  previewLoading,
  previewError,
  onUpdate,
  onCategoryClick,
  imageItems,
  onImageReorder,
  onImageRemove,
  onImageToggleAutoExclude,
  preventionConfig,
  titleGenProgress,
  onSwapStockImage,
  onBulkApplyAttribute,
  attributeMeta,
}: CoupangFieldsSectionProps) {
  const meta = previewData?.meta;
  const payload = previewData?.payload as Record<string, unknown> | undefined;
  /** 등록을 막고 있는 필수 구매옵션 — 미리보기가 알려준다. */
  const buyOptionBlockers = previewData?.blockers || [];
  /**
   * 필수 구매옵션 입력칸의 재료.
   * 1순위: categoryMetaCache (validate-batch/init-job 이 채움)
   * 2순위: 미리보기 응답의 attributes — 캐시가 아직 비어 있어도 입력칸은 떠야 한다.
   *        (캐시만 믿으면 "경고는 뜨는데 고칠 칸이 없는" 막다른 길이 된다. 2026-10-13)
   */
  const effectiveAttributeMeta: AttributeMeta[] = (attributeMeta && attributeMeta.length > 0)
    ? attributeMeta
    : (meta?.attributes || []).map((a) => ({
        attributeTypeName: a.name,
        required: a.required,
        dataType: a.dataType,
        exposed: a.exposed,
        basicUnit: a.basicUnit,
        attributeValues: a.attributeValues,
      }));
  const items = (payload?.sellerProductItemList as Record<string, unknown>[] | undefined) || [];
  const firstItem = items[0] as Record<string, unknown> | undefined;

  const handleNoticeChange = useCallback((fieldName: string, content: string) => {
    const current = product.editedNoticeValues || {};
    onUpdate(product.uid, 'editedNoticeValues', { ...current, [fieldName]: content });
  }, [product.uid, product.editedNoticeValues, onUpdate]);

  const handleAttributeChange = useCallback((attrName: string, value: string) => {
    const current = product.editedAttributeValues || {};
    onUpdate(product.uid, 'editedAttributeValues', { ...current, [attrName]: value });
  }, [product.uid, product.editedAttributeValues, onUpdate]);

  const handleClearAttribute = useCallback((attrName: string) => {
    const current = product.editedAttributeValues || {};
    if (!(attrName in current)) return;
    const next = { ...current };
    delete next[attrName];
    onUpdate(product.uid, 'editedAttributeValues', next);
  }, [product.uid, product.editedAttributeValues, onUpdate]);

  const [bulkAppliedTip, setBulkAppliedTip] = useState<{ attr: string; count: number } | null>(null);
  const handleBulkApply = useCallback((attrName: string, value: string) => {
    if (!onBulkApplyAttribute || !product.editedCategoryCode || !value) return;
    const count = onBulkApplyAttribute(attrName, value, product.editedCategoryCode);
    setBulkAppliedTip({ attr: attrName, count });
    setTimeout(() => setBulkAppliedTip(null), 2500);
  }, [onBulkApplyAttribute, product.editedCategoryCode]);

  // ─── 필수 구매옵션 — 입력칸은 맨 위 "필수 입력" 한 곳뿐 ───
  //   같은 값(개당 중량·용량·수량)이 상단 박스·옵션 섹션·속성 섹션·옵션 태그 네 군데에 따로 떠서
  //   서로 다른 숫자를 보여 주던 문제를 없앤다. 한 칸에 쓰면 구매옵션(editedBuyOptionValues)과
  //   같은 이름의 속성(editedAttributeValues) 양쪽에 같은 값을 기록한다(둘 다 등록 서버로 간다).
  const extractedOpts = meta?.extractedOptions || [];
  const optionWarnings = meta?.optionWarnings || [];
  const requiredBuyOptions = effectiveAttributeMeta.filter(
    (a) => a.required && a.exposed === 'EXPOSED' && a.attributeTypeName !== AGRI_WEIGHT,
  );
  const buyOptNameKey = JSON.stringify(requiredBuyOptions.map((a) => a.attributeTypeName));
  /** 맨 위 블록이 전담하는 항목 — 아래 속성 섹션·옵션 태그에서는 뺀다 */
  const isTopHandled = (name: string) => topHandled(buyOptNameKey, name);
  // 추출기가 값을 못 찾아 넣은 억지 기본값(예: 개당 중량 1g)은 값으로 치지 않는다 — 사람이 실제 값을 넣어야 한다
  const forcedDefaults = forcedDefaultNames(optionWarnings);
  const buyOptValue = (name: string): string => {
    const ov = product.editedBuyOptionValues?.[name];
    if (ov !== undefined) return ov.trim();
    if (forcedDefaults.has(name)) return '';
    const ext = extractedOpts.find((o) => o.name === name);
    return ext ? String(ext.value) : '';
  };
  const choiceGroups = choiceGroupsOf(requiredBuyOptions, optionWarnings);
  const blockerNames = new Set(buyOptionBlockers.map((b) => b.attributeTypeName));
  const buyOptRows = requiredBuyOptions.map((attr) => {
    const name = attr.attributeTypeName;
    const value = buyOptValue(name);
    const group = choiceGroups.find((g) => g.includes(name));
    let state: 'ok' | 'missing' | 'alt' = value ? 'ok' : 'missing';
    if (!value && group) {
      // 택1 그룹은 하나만 채우면 된다. 아직 하나도 없으면 서버가 고른 칸(막힌 칸·기본값이 들어간 칸)만 묻는다.
      if (group.some((n) => buyOptValue(n))) state = 'alt';
      else {
        const asked = group.filter((n) => blockerNames.has(n) || forcedDefaults.has(n) || extractedOpts.some((o) => o.name === n));
        if (asked.length > 0 && !asked.includes(name)) state = 'alt';
      }
    }
    return { attr, name, value, state };
  });
  const buyMissing = buyOptRows.filter((r) => r.state === 'missing').length;
  // 농산물 중량 칸은 카테고리가 실제로 '농산물 중량' 옵션을 요구할 때만 띄운다(개당 중량과 겹쳐 보이던 문제)
  const agriNeeded = effectiveAttributeMeta.length > 0
    ? effectiveAttributeMeta.some((a) => a.required && a.exposed === 'EXPOSED' && a.attributeTypeName === AGRI_WEIGHT)
    : isAgriProduct(product.editedCategoryName);
  const agriWeightNow = resolveAgriWeight(product.editedDisplayProductName, product.name, product.editedAgriWeight);
  const agriPending = agriNeeded && !agriWeightNow;
  const commitBuyOpt = (name: string, raw: string) => {
    const val = raw.trim();
    const nextBuy = { ...(product.editedBuyOptionValues || {}) };
    if (val) nextBuy[name] = val; else delete nextBuy[name];
    onUpdate(product.uid, 'editedBuyOptionValues', nextBuy);
    if (val && meta?.attributes.some((a) => a.name === name)) {
      onUpdate(product.uid, 'editedAttributeValues', { ...(product.editedAttributeValues || {}), [name]: val });
    }
  };
  // 아직 풀리지 않은 추출 경고만 보여 준다 — 사람이 값을 넣었거나 기본값 1개로 충분한 수량 경고는 뺀다
  const openOptionWarnings = optionWarnings.filter((w) => {
    const names = Array.from(w.matchAll(/'([^']+)'/g)).flatMap((m) => m[1].split('/').map((s) => s.trim())).filter(Boolean);
    if (names.length === 0) return true;
    if (names.some((n) => (product.editedBuyOptionValues?.[n] || '').trim())) return false;
    if (names.every((n) => isCountLikeName(n))) return false;
    if (names.includes(AGRI_WEIGHT) && !agriPending) return false;
    return true;
  });
  const optionSummaryText = [
    ...(agriNeeded && agriWeightNow ? [agriWeightNow] : []),
    ...buyOptRows.filter((r) => r.value).map((r) => `${r.name} ${r.value}${r.attr.basicUnit || ''}`),
  ].join(' · ');

  // ─── Required field missing counts ───
  const basicMissing = useMemo(() => {
    let count = 0;
    if (!product.editedName) count++;
    if (!(product.editedDisplayProductName ?? '')) count++;
    if (!product.editedBrand) count++;
    return count;
  }, [product.editedName, product.editedDisplayProductName, product.editedBrand]);

  const categoryMissing = product.editedCategoryCode ? 0 : 1;

  const priceMissing = product.editedSellingPrice > 0 ? 0 : 1;

  // 옵션 미해결 = 아이템명 + 맨 위 "필수 입력"에 남은 구매옵션(억지 기본값은 값으로 치지 않는다)
  const optionMissing = (!(product.editedItemName ?? (firstItem?.itemName as string) ?? product.editedName) ? 1 : 0)
    + buyMissing + (agriPending ? 1 : 0);

  const noticeMissing = useMemo(() => {
    if (!meta) return 0;
    let count = 0;
    for (const nc of meta.noticeCategories) {
      for (const f of nc.fields) {
        const key = `${nc.name}::${f.noticeCategoryDetailName}`;
        const val = product.editedNoticeValues?.[key] ?? f.content;
        if (!val) count++;
      }
    }
    return count;
  }, [meta, product.editedNoticeValues]);

  const attrMissing = (() => {
    if (!meta) return 0;
    let count = 0;
    for (const attr of meta.attributes) {
      if (attr.required && !topHandled(buyOptNameKey, attr.name)) {
        const val = product.editedAttributeValues?.[attr.name];
        if (!val) count++;
      }
    }
    return count;
  })();

  // 필수 속성/고시정보 존재 여부 (readiness 칩 표시 조건) + 미입력 항목 목록 (상단 노출용)
  const requiredAttrCount = meta ? meta.attributes.filter((a) => a.required && !topHandled(buyOptNameKey, a.name)).length : 0;
  const noticeFieldCount = useMemo(
    () => (meta ? meta.noticeCategories.reduce((s, c) => s + c.fields.length, 0) : 0),
    [meta],
  );
  const missingRequiredAttrs = meta ? meta.attributes.filter((a) => a.required && !topHandled(buyOptNameKey, a.name) && !(product.editedAttributeValues?.[a.name])) : [];
  // 자동기입했지만 "추정(불확실)"한 ENUM 속성 — meta.attributes 에서 해당 항목(허용값 포함)만 추림
  const uncertainAttrs = useMemo(
    () => {
      if (!meta || !product.autoFilledUncertain?.length) return [];
      const set = new Set(product.autoFilledUncertain);
      return meta.attributes.filter((a) => set.has(a.name));
    },
    [meta, product.autoFilledUncertain],
  );
  // 추정값 확인(확정) — autoFilledUncertain 에서 제거하면 "확인 필요" 목록에서 사라짐
  const confirmUncertain = useCallback((attrName: string) => {
    const cur = product.autoFilledUncertain || [];
    onUpdate(product.uid, 'autoFilledUncertain', cur.filter((n) => n !== attrName));
  }, [product.uid, product.autoFilledUncertain, onUpdate]);

  const missingRequiredNotices = useMemo(() => {
    if (!meta) return [] as { ncName: string; fieldName: string; key: string }[];
    const out: { ncName: string; fieldName: string; key: string }[] = [];
    for (const nc of meta.noticeCategories) {
      for (const f of nc.fields) {
        const key = `${nc.name}::${f.noticeCategoryDetailName}`;
        const val = product.editedNoticeValues?.[key] ?? f.content;
        if (!val) out.push({ ncName: nc.name, fieldName: f.noticeCategoryDetailName, key });
      }
    }
    return out;
  }, [meta, product.editedNoticeValues]);


  const requiredMissingTotal = buyMissing + (agriPending ? 1 : 0) + missingRequiredAttrs.length + missingRequiredNotices.length;
  // 원본 네이버 페이지를 왼쪽 절반 창으로 띄운다 (같은 이름의 창을 재사용해 상품을 넘겨도 탭이 쌓이지 않는다)
  const openOriginalSide = useCallback(() => {
    const url = product.sourceUrl || `https://search.shopping.naver.com/catalog/${product.productCode}`;
    const w = Math.round(window.screen.availWidth / 2);
    window.open(url, 'naver-original', `left=0,top=0,width=${w},height=${window.screen.availHeight}`);
  }, [product.sourceUrl, product.productCode]);
  // 상품을 바꿀 때마다 원본 창을 현재 상품 페이지로 맞춘다 — 옆에 띄워 두고 보며 작성
  useEffect(() => {
    openOriginalSide();
  }, [product.uid, openOriginalSide]);

  // Section refs for scroll-to
  const sectionRefs = useRef<Record<string, HTMLDivElement | null>>({});

  const scrollToSection = useCallback((id: string) => {
    sectionRefs.current[id]?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, []);

  // Quick summary items — 핵심 값(노출명/가격/옵션 등)을 한눈에 보이게 실제 값 표시
  const displayName = product.editedDisplayProductName ?? '';
  const agriResolved = resolveAgriWeight(product.editedDisplayProductName, product.name, product.editedAgriWeight);
  // 사용자가 명시적으로 비운 buyOption — 차단 가드 발동 조건과 일치
  const userClearedBuyOpts = Object.entries(product.editedBuyOptionValues || {})
    .filter(([, v]) => v !== undefined && !v.trim())
    .map(([k]) => k);
  // 사용자가 채운 buyOption (요약 표시용)
  const userFilledBuyOpts = Object.entries(product.editedBuyOptionValues || {})
    .filter(([, v]) => !!v?.trim());

  const optionOk = !agriPending && buyMissing === 0 && userClearedBuyOpts.length === 0;
  const optionValue: string = (() => {
    if (agriPending) return '중량 미확정';
    if (buyMissing > 0) return `${buyOptRows.find((r) => r.state === 'missing')?.name ?? '옵션'} 미입력`;
    if (userClearedBuyOpts.length > 0) return `${userClearedBuyOpts[0]} 비움`;
    const parts: string[] = [];
    if (agriNeeded && agriResolved) parts.push(agriResolved);
    for (const [k, v] of userFilledBuyOpts.slice(0, 2)) parts.push(`${k}:${v}`);
    return parts.length > 0 ? parts.join(' / ') : '자동';
  })();

  const summaryItems: QuickSummaryItem[] = (() => {
    const base: QuickSummaryItem[] = [
      {
        label: '노출상품명',
        value: displayName ? (displayName.length > 24 ? `${displayName.slice(0, 22)}…` : displayName) : '미입력',
        ok: !!displayName,
        sectionId: 'basic',
      },
      {
        label: '판매가',
        value: product.editedSellingPrice > 0 ? `₩${product.editedSellingPrice.toLocaleString()}` : '미입력',
        ok: product.editedSellingPrice > 0,
        sectionId: 'price',
      },
      {
        label: '옵션',
        value: optionValue,
        ok: optionOk,
        sectionId: 'required',
      },
      {
        label: '카테고리',
        value: product.editedCategoryCode ? product.editedCategoryName.split('>').pop()?.trim() || '선택됨' : '미선택',
        ok: !!product.editedCategoryCode,
        sectionId: 'category',
      },
      {
        label: '이미지',
        value: `${imageItems.length}장`,
        ok: imageItems.length > 0,
        sectionId: 'image',
      },
      {
        label: '브랜드',
        value: product.editedBrand || '미입력',
        ok: !!product.editedBrand,
        sectionId: 'basic',
      },
    ];
    // 카테고리 연동 필수 항목 — readiness 가 6/6 거짓 초록으로 뜨던 누락. 속성/고시정보를 정직하게 반영.
    if (meta && requiredAttrCount > 0) {
      base.push({
        label: '속성',
        value: attrMissing > 0 ? `${attrMissing}개 미입력` : '완료',
        ok: attrMissing === 0,
        sectionId: 'attr',
      });
    }
    if (meta && noticeFieldCount > 0) {
      base.push({
        label: '고시정보',
        value: noticeMissing > 0 ? `${noticeMissing}개 미입력` : '완료',
        ok: noticeMissing === 0,
        sectionId: 'notice',
      });
    }
    return base;
  })();

  return (
    <div className="space-y-2.5">

      {/* Quick Summary Card */}
      <QuickSummaryCard items={summaryItems} scrollToSection={scrollToSection} />
      <ProductReviewGuide
        productCode={product.productCode}
        sourceUrl={product.sourceUrl}
        missingAttrs={missingRequiredAttrs.length}
        missingNotices={missingRequiredNotices.length}
        missingBuyOpts={buyMissing + (agriPending ? 1 : 0)}
        onOpenDetailTab={onOpenDetailTab}
        originalOptions={(product.catalogSource?.options ?? []).map(originalOptionText).filter(Boolean)}
      />
      {product.catalogSource && (
        <details id="pd-original" open className="rounded-lg border border-blue-200 bg-blue-50 p-3 text-sm">
          <summary className="cursor-pointer font-semibold text-blue-900">네이버 원본 옵션·고시정보 확인</summary>
          <p className="mt-2 text-blue-900">{product.catalogSource.categoryPath}</p>
          <p className="mt-1 text-gray-600">원본 정보를 참고하여 아래 쿠팡 옵션과 상품정보제공고시를 확인해주세요.</p>
          {/* 원본 네이버 페이지를 화면 왼쪽 절반에 따로 띄운다 — 이 패널과 나란히 보고 옵션값을 대조 */}
          <button
            type="button"
            onClick={openOriginalSide}
            className="mt-2 rounded-md border border-blue-400 bg-white px-3 py-1.5 text-sm font-semibold text-blue-800 hover:bg-blue-100"
          >
            원본 페이지 옆에 띄우기 (왼쪽 창)
          </button>
          <div className="mt-2 space-y-3">
            {(() => {
              const optTexts = product.catalogSource.options.map((o) => typeof o === 'string' ? o : JSON.stringify(o));
              const notice = noticeRows(product.catalogSource.notice);
              const texts = [product.name, product.catalogSource.categoryPath, ...optTexts, ...notice.map((r) => `${r.label} ${r.value}`)].join(' | ');
              const vol = Array.from(new Set(Array.from(texts.matchAll(/(\d+(?:\.\d+)?)\s*(kg|g|ml|mL|L|l)\b/gi)).map((m) => m[0].replace(/\s+/g, '')))).slice(0, 4);
              const cnt = Array.from(new Set(Array.from(texts.matchAll(/(\d+)\s*(개|팩|봉|입|EA|세트|병|캔|포)\b/gi)).map((m) => m[0].replace(/\s+/g, '')))).slice(0, 4);
              const noticeKeyRows = notice.filter((r) => /용량|중량|수량|개수|내용량/.test(r.label)).slice(0, 4);
              return (
                <div className="rounded-md border-2 border-blue-400 bg-white p-2.5 space-y-1">
                  <p className="text-sm font-bold text-blue-900">핵심 수치 (원본 기준)</p>
                  <p className="text-base text-gray-900">
                    <span className="font-semibold">용량: </span>
                    {vol.length ? vol.join(' · ') : <span className="font-semibold text-red-600">원본에서 못 찾음 — 원본 페이지에서 확인</span>}
                  </p>
                  <p className="text-base text-gray-900">
                    <span className="font-semibold">개수: </span>
                    {cnt.length ? cnt.join(' · ') : <span className="font-semibold text-red-600">원본에서 못 찾음 — 원본 페이지에서 확인</span>}
                  </p>
                  {noticeKeyRows.map((r, i) => (
                    <p key={i} className="text-sm text-gray-800">{r.label}: {r.value}</p>
                  ))}
                </div>
              );
            })()}
            <div>
              <p className="text-sm font-bold text-blue-900 mb-1">원본 옵션 (네이버 수집값)</p>
              {product.catalogSource.options.length === 0 ? (
                <p className="text-sm text-gray-600">수집된 옵션이 없습니다.</p>
              ) : (
                <ul className="space-y-1 rounded-md bg-white p-2 border border-blue-100">
                  {product.catalogSource.options.map((option, i) => {
                    const text = originalOptionText(option);
                    return text ? <li key={i} className="text-sm font-semibold text-gray-900">· {text}</li> : null;
                  })}
                </ul>
              )}
            </div>
            <div>
              <p className="text-sm font-bold text-blue-900 mb-1">원본 고시정보</p>
              {noticeRows(product.catalogSource.notice).length === 0 ? (
                <p className="text-sm text-gray-600">수집된 고시정보가 없습니다.</p>
              ) : (
                <dl className="grid grid-cols-1 gap-1 rounded-md bg-white p-2 border border-blue-100">
                  {noticeRows(product.catalogSource.notice).map((r, i) => (
                    <div key={i} className="text-sm">
                      <dt className="inline font-semibold text-gray-700">{r.label}: </dt>
                      <dd className="inline text-gray-900">{r.value}</dd>
                    </div>
                  ))}
                </dl>
              )}
            </div>
          </div>
        </details>
      )}

      {/* 필수 입력 — 등록에 꼭 필요한 값은 전부 이 한 곳에서만 입력한다(아래 섹션에는 같은 칸을 두지 않는다).
          구매옵션은 채운 뒤에도 여기 남아 있어 수정도 여기서 한다. */}
      {meta && (requiredMissingTotal > 0 || buyOptRows.length > 0 || agriNeeded) && (
        <div
          id="pd-required"
          ref={(el) => { sectionRefs.current['required'] = el; }}
          data-field-scope
          className={`rounded-lg border-2 p-3 mb-3 ${requiredMissingTotal > 0 ? 'border-red-300 bg-red-50/60' : 'border-emerald-300 bg-emerald-50/50'}`}
        >
          <div className="flex items-center gap-1.5 mb-2">
            {requiredMissingTotal > 0
              ? <AlertTriangle className="w-4 h-4 text-red-500" />
              : <CheckCircle2 className="w-4 h-4 text-emerald-600" />}
            <span className={`text-sm font-bold ${requiredMissingTotal > 0 ? 'text-red-700' : 'text-emerald-700'}`}>
              {requiredMissingTotal > 0
                ? `필수 입력 — 빨간 칸 ${requiredMissingTotal}개만 채우면 됩니다`
                : '필수 입력 완료 — 값을 고칠 때도 여기서'}
            </span>
          </div>
          {buyOptionBlockers.length > 0 && (
            <p className="text-xs text-red-700 mb-2">
              쿠팡은 구매옵션 값으로 &quot;상세페이지 참조&quot; 같은 문구를 받지 않습니다. 원본 페이지를 보고 실제 숫자를 넣어주세요.
            </p>
          )}
          <div className="space-y-2.5">
            {agriNeeded && <WeightOptionField product={product} onUpdate={onUpdate} />}
            {buyOptRows.map((r) => {
              const ext = forcedDefaults.has(r.name) ? undefined : extractedOpts.find((o) => o.name === r.name);
              return (
                <div key={`buy:${r.name}`}>
                  <RequiredBuyOptionField
                    attr={r.attr}
                    value={r.value}
                    ext={ext}
                    override={product.editedBuyOptionValues?.[r.name]}
                    optional={r.state === 'alt'}
                    onCommit={(v) => commitBuyOpt(r.name, v)}
                  />
                  {r.state === 'alt' && (
                    <p className="text-[11px] text-gray-500 mt-0.5">택1 항목 — 다른 칸에 값을 넣었으면 비워 두세요.</p>
                  )}
                  {r.state === 'missing' && forcedDefaults.has(r.name) && (
                    <p className="text-[11px] text-red-600 mt-0.5">상품명에서 값을 찾지 못했습니다. 원본 페이지의 실제 값을 넣어주세요.</p>
                  )}
                </div>
              );
            })}
            {missingRequiredAttrs.map((attr) => (
              // key는 attr.name(안정) — index 키를 쓰면 필드를 채워 리스트에서 빠질 때
              // 형제들의 index가 밀려 리마운트되며 포커스 손실·한글 IME 조합이 끊긴다.
              <div key={attr.name} className="flex items-center gap-2 border-l-2 border-l-red-400 pl-2">
                <label className="text-xs w-32 shrink-0 truncate text-red-600 font-medium" title={attr.name}>
                  {attr.name}<span className="text-red-500">*</span>
                </label>
                <AttrControl
                  attr={attr}
                  value={product.editedAttributeValues?.[attr.name] ?? ''}
                  required
                  onChange={(v) => handleAttributeChange(attr.name, v)}
                />
              </div>
            ))}
            {missingRequiredNotices.map((n) => (
              <div key={n.key} className="flex items-center gap-2 border-l-2 border-l-red-400 pl-2">
                <label className="text-xs w-32 shrink-0 truncate text-red-600 font-medium" title={`${n.ncName} · ${n.fieldName}`}>
                  {n.fieldName}<span className="text-red-500">*</span>
                </label>
                <DraftTextInput
                  value={product.editedNoticeValues?.[n.key] ?? ''}
                  onCommit={(v) => handleNoticeChange(n.key, v)}
                  className="flex-1 px-2 py-1 border border-red-300 bg-red-50 rounded text-xs focus:ring-1 focus:ring-[#E31837] outline-none"
                  placeholder="값 입력"
                />
              </div>
            ))}
          </div>
          {openOptionWarnings.length > 0 && (
            <div className="mt-2 space-y-0.5">
              {openOptionWarnings.map((w, i) => (
                <p key={i} className="text-[11px] text-red-600">· {w}</p>
              ))}
            </div>
          )}
          <p className="text-xs text-gray-600 mt-2">필수값 입력칸은 여기 한 곳뿐입니다. Enter 로 다음 칸으로 넘어갑니다.</p>
        </div>
      )}

      {/* 인증(KC) — 소싱한 인증번호가 등록에 반영되는지 등록 전에 보여준다.
          전기용품·어린이제품 등을 인증정보 없이 올리면 쿠팡 판매정지 사유가 될 수 있다. */}
      {product.certPreview && product.certPreview.status !== 'none' && (
        product.certPreview.status === 'ok' ? (
          <div className="rounded-lg border border-emerald-300 bg-emerald-50/60 p-2.5 mb-3">
            <div className="flex items-center gap-1.5 mb-1">
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
              <span className="text-xs font-semibold text-emerald-700">인증정보 등록 ({product.certPreview.matched.length}건)</span>
            </div>
            {product.certPreview.matched.map((m) => (
              <div key={m.certificationType} className="text-[10px] text-emerald-800 border-l-2 border-l-emerald-400 pl-2">
                {m.certificationName} · {m.checkboxOnly
                  ? <span className="text-emerald-700">체크 표시 (쿠팡에 인증번호 입력칸이 없는 항목)</span>
                  : <span className="font-mono">{m.certificationCode}</span>}
              </div>
            ))}
          </div>
        ) : (
          <div className={`rounded-lg border-2 p-3 mb-3 ${product.certPreview.status === 'failed' ? 'border-red-300 bg-red-50/60' : 'border-amber-300 bg-amber-50/60'}`}>
            <div className="flex items-center gap-1.5 mb-2">
              <AlertTriangle className={`w-3.5 h-3.5 ${product.certPreview.status === 'failed' ? 'text-red-500' : 'text-amber-500'}`} />
              <span className={`text-xs font-semibold ${product.certPreview.status === 'failed' ? 'text-red-700' : 'text-amber-700'}`}>
                {product.certPreview.status === 'failed' ? '인증정보 미반영 — 인증대상아님으로 등록됨' : '인증정보 일부 미반영'}
              </span>
            </div>
            {product.certPreview.matched.length > 0 && (
              <div className="space-y-1 mb-1.5">
                {product.certPreview.matched.map((m) => (
                  <div key={m.certificationType} className="text-[10px] text-emerald-700 border-l-2 border-l-emerald-400 pl-2">
                    반영됨 · {m.certificationName} · {m.checkboxOnly
                      ? '체크 표시 (인증번호 입력칸 없는 항목)'
                      : <span className="font-mono">{m.certificationCode}</span>}
                  </div>
                ))}
              </div>
            )}
            {product.certPreview.unmatched.map((u) => (
              <div key={u} className="text-[10px] text-red-600 border-l-2 border-l-red-400 pl-2 break-all">
                빠짐 · {u}
              </div>
            ))}
            {product.certPreview.message && (
              <p className="text-[10px] text-gray-600 mt-1.5">{product.certPreview.message}</p>
            )}
            <p className="text-[10px] text-red-500/80 mt-1.5">
              카테고리를 바꾸면 다시 계산됩니다. 그래도 안 붙으면 등록 후 쿠팡 윙에서 인증번호를 직접 입력해주세요.
            </p>
          </div>
        )
      )}

      {/* 확인 필요 — 자동으로 채웠지만 상품명에서 확실히 못 찾은 "추정값"(주로 ENUM 첫값). 클릭 한 번으로 확정/변경. */}
      {meta && uncertainAttrs.length > 0 && (
        <div className="rounded-lg border-2 border-blue-300 bg-blue-50/60 p-3 mb-3">
          <div className="flex items-center gap-1.5 mb-2">
            <AlertTriangle className="w-3.5 h-3.5 text-blue-500" />
            <span className="text-xs font-semibold text-blue-700">
              확인 필요 — 자동 추정값 ({uncertainAttrs.length}개) · 맞으면 ✓, 아니면 선택
            </span>
          </div>
          <div className="space-y-1.5">
            {uncertainAttrs.map((attr) => (
              <div key={attr.name} className="flex items-center gap-2 border-l-2 border-l-blue-400 pl-2">
                <label className="text-[10px] w-28 shrink-0 truncate text-blue-700 font-medium" title={attr.name}>
                  {attr.name}
                </label>
                <AttrControl
                  attr={attr}
                  value={product.editedAttributeValues?.[attr.name] ?? ''}
                  required
                  onChange={(v) => { handleAttributeChange(attr.name, v); confirmUncertain(attr.name); }}
                />
                <button
                  onClick={() => confirmUncertain(attr.name)}
                  title="이 추정값이 맞음 — 확정"
                  className="text-[10px] px-2 py-1 rounded bg-blue-500 text-white hover:bg-blue-600 shrink-0"
                >
                  ✓ 확인
                </button>
              </div>
            ))}
          </div>
          <p className="text-[10px] text-blue-500/80 mt-1.5">자동으로 채웠지만 상품명에서 확실히 못 찾은 값입니다. ✓ 누르거나 선택하면 사라집니다.</p>
        </div>
      )}

      {/* ❶ 기본정보 */}
      <div ref={(el) => { sectionRefs.current['basic'] = el; }}>
      <CollapsibleSection
        title="기본정보"
        icon={<Package className="w-3.5 h-3.5 text-blue-500" />}
        defaultOpen={true}
        missingCount={basicMissing}
        allComplete={basicMissing === 0}
      >
        {/* 원본상품명 (읽기전용) */}
        {product.name && (
          <div>
            <OptionalLabel>원본상품명</OptionalLabel>
            <div className="px-3 py-1.5 bg-gray-50 rounded-lg text-xs text-gray-500 break-all leading-relaxed">{product.name}</div>
          </div>
        )}

        {/* 판매자상품명 */}
        <div className={!product.editedName ? 'border-l-2 border-l-red-400 pl-3' : ''}>
          <RequiredLabel empty={!product.editedName}>판매자상품명 (sellerProductName)</RequiredLabel>
          <DraftTextInput
            value={product.editedName}
            onCommit={(v) => onUpdate(product.uid, 'editedName', v)}
            className={inputRequired(!product.editedName)}
            placeholder="판매자상품명 입력"
          />
          <p className="text-[10px] text-gray-400 mt-0.5">{product.editedName.length}자</p>
        </div>

        {/* 노출상품명 */}
        {(() => {
          const dpn = product.editedDisplayProductName ?? '';
          const isEmpty = !dpn;
          // 카테고리 있는데 노출상품명 없으면 → 자동 생성 대기 중
          // titleGenProgress 가 done==total 이면 자동 생성 끝 — 빈 상태면 사용자 수동 입력 가능하게 잠금 해제
          const titleGenComplete = !!titleGenProgress
            && titleGenProgress.total > 0
            && titleGenProgress.done >= titleGenProgress.total;
          const isGenerating = isEmpty && !!product.editedCategoryCode && !titleGenComplete;
          // 자동 생성 100% 끝났는데 input이 비어있는 좀비 상태 — 사용자에게 직접 입력 요구
          const isGenerationFailedZombie = isEmpty && !!product.editedCategoryCode && titleGenComplete;
          // 브랜드 누출 감지 (3자+ n-gram 매칭)
          const brandLeak = (() => {
            if (!dpn || !product.brand || product.brand.length < 2) return '';
            const brandClean = product.brand.toLowerCase().replace(/[^가-힣a-z0-9]/g, '');
            if (brandClean.length < 3) return '';
            const dpnTokens = dpn.toLowerCase().split(/\s+/);
            for (const token of dpnTokens) {
              if (token.length < 3) continue;
              const tokenClean = token.replace(/[^가-힣a-z0-9]/g, '');
              // 브랜드 3자+ n-gram 매칭
              for (let len = 3; len <= brandClean.length; len++) {
                for (let i = 0; i <= brandClean.length - len; i++) {
                  const ng = brandClean.slice(i, i + len);
                  if (tokenClean.includes(ng) || ng.includes(tokenClean)) return token;
                }
              }
            }
            return '';
          })();
          return (
            <div className={isEmpty ? (isGenerating ? 'border-l-2 border-l-purple-400 pl-3' : 'border-l-2 border-l-red-400 pl-3') : ''}>
              <RequiredLabel empty={isEmpty && !isGenerating}>노출상품명 (displayProductName)</RequiredLabel>
              <div className="relative">
                <DraftTextInput
                  value={dpn}
                  onCommit={(v) => onUpdate(product.uid, 'editedDisplayProductName', v)}
                  className={isGenerating
                    ? 'w-full px-3 py-2 border border-purple-300 bg-purple-50 rounded-lg text-sm focus:ring-2 focus:ring-purple-500 focus:border-purple-500 outline-none transition'
                    : brandLeak
                      ? `${inputBase} border-orange-300 bg-orange-50`
                      : inputRequired(isEmpty)}
                  placeholder={isGenerating
                    ? titleGenProgress
                      ? `자동 생성 중 (${titleGenProgress.done}/${titleGenProgress.total} — ${Math.round((titleGenProgress.done / titleGenProgress.total) * 100)}%)...`
                      : '자동 생성 대기 중...'
                    : isGenerationFailedZombie
                      ? '⚠ 자동 생성 실패 — 직접 입력 필수 (입력 안하면 등록 차단)'
                      : '노출상품명 입력'}
                />
                {isGenerating && (
                  <Loader2 className="absolute right-3 top-1/2 -translate-y-1/2 w-4 h-4 animate-spin text-purple-500" />
                )}
              </div>
              {brandLeak ? (
                <p className="text-[10px] text-orange-600 mt-0.5 flex items-center gap-1">
                  <AlertTriangle className="w-3 h-3" />
                  브랜드 누출 감지: &quot;{brandLeak}&quot; (브랜드: {product.brand})
                </p>
              ) : (
                <p className="text-[10px] text-gray-400 mt-0.5">
                  {isGenerating
                    ? titleGenProgress
                      ? `노출상품명 생성 중... ${titleGenProgress.done}/${titleGenProgress.total}`
                      : '카테고리 매칭 완료 후 자동 생성됩니다'
                    : `${dpn.length}자`}
                </p>
              )}
            </div>
          );
        })()}

        {/* 브랜드 */}
        <div className={!product.editedBrand ? 'border-l-2 border-l-red-400 pl-3' : ''}>
          <RequiredLabel empty={!product.editedBrand}>브랜드</RequiredLabel>
          <DraftTextInput
            value={product.editedBrand}
            onCommit={(v) => onUpdate(product.uid, 'editedBrand', v)}
            className={inputRequired(!product.editedBrand)}
            placeholder="브랜드 입력"
          />
        </div>

        {/* 제조사 */}
        <div>
          <OptionalLabel>제조사</OptionalLabel>
          <DraftTextInput
            value={product.editedManufacturer ?? ''}
            onCommit={(v) => onUpdate(product.uid, 'editedManufacturer', v)}
            className={inputNormal}
            placeholder="비워두면 브랜드와 동일"
          />
        </div>

        {/* 상품군 (읽기전용 — 노출상품명에서 자동 파생) */}
        <ReadonlyField label="상품군 (generalProductName)" value={(product.editedDisplayProductName || product.name || product.editedName || '').slice(0, 100)} />
      </CollapsibleSection>
      </div>

      {/* ❷ 카테고리 */}
      <div ref={(el) => { sectionRefs.current['category'] = el; }}>
      <CollapsibleSection
        title="카테고리"
        icon={<Layers className="w-3.5 h-3.5 text-indigo-500" />}
        defaultOpen={true}
        missingCount={categoryMissing}
        allComplete={categoryMissing === 0}
      >
        <div className={!product.editedCategoryCode ? 'border-l-2 border-l-red-400 pl-3' : ''}>
          <RequiredLabel empty={!product.editedCategoryCode}>카테고리코드</RequiredLabel>
          <button
            onClick={() => onCategoryClick(product.uid)}
            className={`w-full text-left px-3 py-2 border rounded-lg text-sm transition flex items-center gap-2 ${
              product.editedCategoryCode
                ? 'border-gray-200 hover:border-[#E31837]'
                : 'border-red-300 bg-red-50 hover:border-red-400'
            }`}
          >
            {product.editedCategoryCode ? (
              <>
                <span className="font-mono text-xs text-gray-500">{product.editedCategoryCode}</span>
                <span className="flex-1 text-gray-900">{product.editedCategoryName}</span>
              </>
            ) : (
              <span className="text-gray-400">카테고리를 선택해주세요</span>
            )}
          </button>
        </div>

        {product.editedCategoryCode && (
          <div className="flex items-center gap-4 text-xs text-gray-500 mt-1">
            {product.categoryConfidence > 0 && (
              <span className="inline-flex items-center gap-1">
                매칭 신뢰도:
                <span className={`font-medium ${
                  product.categoryConfidence >= 0.85 ? 'text-green-600' :
                  product.categoryConfidence >= 0.5 ? 'text-yellow-600' : 'text-gray-400'
                }`}>
                  {Math.round(product.categoryConfidence * 100)}%
                </span>
              </span>
            )}
            {product.categorySource && (
              <span>소스: <span className="text-gray-700">{product.categorySource}</span></span>
            )}
            {/* low-confidence 자동 매칭 → 사용자 확인 필요 표시 */}
            {product.categoryConfidence < 0.85
              && product.categorySource !== 'manual'
              && product.categorySource !== 'learned'
              && !product.categoryReviewed && (
              <button
                type="button"
                onClick={() => onUpdate(product.uid, 'categoryReviewed', true)}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-orange-100 text-orange-700 hover:bg-orange-200 transition text-[10px] font-medium"
                title="카테고리 자동 매칭 신뢰도가 낮습니다. 클릭해 사용자 확인 처리하면 등록 가능."
              >
                <AlertTriangle className="w-3 h-3" /> 확인 필요 (클릭해 승인)
              </button>
            )}
            {product.categoryReviewed && product.categorySource !== 'manual' && product.categorySource !== 'learned' && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-blue-50 text-blue-700 text-[10px] font-medium">
                <CheckCircle2 className="w-3 h-3" /> 확인됨
              </span>
            )}
          </div>
        )}
      </CollapsibleSection>
      </div>

      {/* ❸ 가격/재고 */}
      <div ref={(el) => { sectionRefs.current['price'] = el; }}>
      <CollapsibleSection
        title="가격/재고"
        icon={<DollarSign className="w-3.5 h-3.5 text-green-500" />}
        defaultOpen={true}
        missingCount={priceMissing}
        allComplete={priceMissing === 0}
      >
        {/* 원가 (도매가) — 편집 가능 (크롤러가 추출한 값이 틀릴 때 수동 보정) */}
        <div>
          <OptionalLabel>원가 (도매가)</OptionalLabel>
          <input
            type="number"
            value={product.sourcePrice}
            onChange={(e) => onUpdate(product.uid, 'sourcePrice', Number(e.target.value) || 0)}
            className={`${inputNormal} text-right tabular-nums`}
            placeholder="0"
          />
          <p className="text-[10px] text-gray-400 mt-0.5">
            소싱처 원가가 틀리면 수정하세요. 판매가/정가는 별도로 조정합니다.
          </p>
        </div>

        {/* 판매가 */}
        <div className={product.editedSellingPrice <= 0 ? 'border-l-2 border-l-red-400 pl-3' : ''}>
          <RequiredLabel empty={product.editedSellingPrice <= 0}>판매가 (salePrice)</RequiredLabel>
          <input
            type="number"
            value={product.editedSellingPrice}
            onChange={(e) => onUpdate(product.uid, 'editedSellingPrice', Number(e.target.value))}
            className={`${inputRequired(product.editedSellingPrice <= 0)} text-right tabular-nums text-[#E31837] font-medium`}
          />
        </div>

        <div className="grid grid-cols-3 gap-3">
          {/* 정가 (할인태그용) */}
          <div>
            <OptionalLabel>정가 (할인태그용)</OptionalLabel>
            <input
              type="number"
              value={product.editedOriginalPrice ?? ''}
              onChange={(e) => onUpdate(product.uid, 'editedOriginalPrice', Number(e.target.value) || 0)}
              className={`${inputNormal} text-right tabular-nums`}
              placeholder="0"
            />
          </div>

          {/* 재고 */}
          <div>
            <OptionalLabel>재고 (maximumBuyCount)</OptionalLabel>
            <input
              type="number"
              value={product.editedStock ?? 999}
              onChange={(e) => onUpdate(product.uid, 'editedStock', Number(e.target.value) || 0)}
              className={`${inputNormal} text-right tabular-nums`}
            />
          </div>

          {/* 인당 최대구매 */}
          <div>
            <OptionalLabel>인당 최대구매</OptionalLabel>
            <input
              type="number"
              value={product.editedMaxBuyPerPerson ?? 0}
              onChange={(e) => onUpdate(product.uid, 'editedMaxBuyPerPerson', Number(e.target.value) || 0)}
              className={`${inputNormal} text-right tabular-nums`}
              min={0}
            />
            <p className="text-[10px] text-gray-400 mt-0.5">0 = 무제한</p>
          </div>
        </div>
      </CollapsibleSection>
      </div>

      {/* ❹ 옵션/아이템 — 핵심 필수값이라 가격 바로 다음(한눈에). 쿠팡윙 "옵션 용량 오류" 직접 수정, 기본 펼침 */}
      <div ref={(el) => { sectionRefs.current['option'] = el; }}>
      <CollapsibleSection
        title="옵션/아이템"
        icon={<Tag className="w-3.5 h-3.5 text-blue-500" />}
        defaultOpen={true}
        missingCount={optionMissing}
        allComplete={optionMissing === 0}
        badge={meta?.extractedOptions.length ? `${meta.extractedOptions.length}개 추출` : undefined}
      >
        {/* 아이템명 */}
        <div className={!(product.editedItemName ?? (firstItem?.itemName as string) ?? product.editedName) ? 'border-l-2 border-l-red-400 pl-3' : ''}>
          <RequiredLabel empty={!(product.editedItemName ?? (firstItem?.itemName as string) ?? product.editedName)}>아이템명 (itemName)</RequiredLabel>
          <DraftTextInput
            value={product.editedItemName ?? (firstItem?.itemName as string) ?? product.editedName}
            onCommit={(v) => onUpdate(product.uid, 'editedItemName', v)}
            className={inputRequired(!(product.editedItemName ?? (firstItem?.itemName as string) ?? product.editedName))}
            placeholder="자동 생성"
          />
        </div>

        {/* 단위수량 */}
        <div>
          <RequiredLabel>단위수량 (unitCount)</RequiredLabel>
          <input
            type="number"
            value={product.editedUnitCount ?? meta?.totalUnitCount ?? 1}
            onChange={(e) => onUpdate(product.uid, 'editedUnitCount', Number(e.target.value) || 1)}
            className={`${inputNormal} text-right tabular-nums`}
            min={1}
          />
        </div>

        {/* 중량·용량·수량 같은 필수 옵션값의 입력칸은 맨 위 "필수 입력" 한 곳에만 있다.
            예전엔 여기(중량칸·필수 구매옵션 박스)와 속성 섹션에도 같은 칸이 따로 떠서 어디에 넣어야 하는지 헷갈렸다. */}
        {(buyOptRows.length > 0 || agriNeeded) && (
          <div className="rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-700 flex items-center justify-between gap-2">
            <span>
              옵션값: <span className="font-semibold text-gray-900">{optionSummaryText || '미입력'}</span>
            </span>
            <button
              type="button"
              onClick={() => scrollToSection('required')}
              className="shrink-0 rounded border border-gray-300 bg-white px-2 py-1 text-[11px] font-semibold text-gray-800 hover:bg-gray-100"
            >
              맨 위 &quot;필수 입력&quot;에서 수정
            </button>
          </div>
        )}

        {/* 추출된 옵션 태그 — 클릭해서 인라인 편집 */}
        {meta && meta.extractedOptions.some((opt) => !isTopHandled(opt.name)) && (
          <div className="mt-2">
            <div className="flex items-center justify-between mb-1">
              <OptionalLabel>추출된 옵션 태그 <span className="text-gray-400 font-normal">(클릭해서 수정)</span></OptionalLabel>
              <span
                className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${
                  meta.optionConfidence >= 80 ? 'bg-green-100 text-green-700' :
                  meta.optionConfidence >= 50 ? 'bg-yellow-100 text-yellow-700' :
                  'bg-gray-100 text-gray-500'
                }`}
                title="옵션 추출 신뢰도"
              >
                신뢰도 {meta.optionConfidence}%
              </span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {meta.extractedOptions.filter((opt) => !isTopHandled(opt.name)).map((opt, i) => {
                const override = product.editedAttributeValues?.[opt.name];
                const displayValue = override ?? String(opt.value);
                const edited = override !== undefined && override !== String(opt.value);
                return (
                  <EditableExtractedTag
                    key={`${opt.name}-${i}`}
                    name={opt.name}
                    value={displayValue}
                    unit={opt.unit}
                    edited={edited}
                    onSave={(newVal) => handleAttributeChange(opt.name, newVal)}
                    onClear={() => handleClearAttribute(opt.name)}
                  />
                );
              })}
            </div>
            <div className="flex items-center gap-4 text-[10px] text-gray-500 mt-1.5">
              <span>
                신뢰도: <strong className={meta.optionConfidence >= 80 ? 'text-green-600' : meta.optionConfidence >= 50 ? 'text-yellow-600' : 'text-gray-400'}>{meta.optionConfidence}%</strong>
              </span>
            </div>
          </div>
        )}
      </CollapsibleSection>
      </div>

      {/* ❺ 이미지 */}
      <div ref={(el) => { sectionRefs.current['image'] = el; }}>
      <ImageSectionWithPreview
        imageItems={imageItems}
        onImageReorder={onImageReorder}
        onImageRemove={onImageRemove}
        onImageToggleAutoExclude={onImageToggleAutoExclude}
        preventionConfig={preventionConfig}
        productCode={product.productCode}
        stockCategoryKey={product.stockCategoryKey}
        onSwapStockImage={onSwapStockImage}
        productUid={product.uid}
        productName={product.editedDisplayProductName || product.editedName || product.name}
      />
      </div>

      {/* ── 카테고리 연동 필수 항목 ── */}
      <div className="flex items-center gap-2 pt-1">
        <div className="flex-1 h-px bg-gray-200" />
        <span className="text-[10px] text-gray-400 font-medium">카테고리 연동 필수 항목</span>
        <div className="flex-1 h-px bg-gray-200" />
      </div>

      {/* ❺ 고시정보 */}
      <div ref={(el) => { sectionRefs.current['notice'] = el; }}>
      <CollapsibleSection
        title="고시정보"
        icon={<FileText className="w-3.5 h-3.5 text-purple-500" />}
        defaultOpen={true}
        badge={meta?.noticeCategories.length ? `${meta.noticeCategories.reduce((s, c) => s + c.fieldCount, 0)}개 필드` : undefined}
        missingCount={noticeMissing > 0 ? noticeMissing : undefined}
        allComplete={meta !== undefined && noticeMissing === 0}
      >
        {previewLoading ? (
          <div className="flex items-center gap-2 py-3 text-gray-400 text-xs">
            <Loader2 className="w-4 h-4 animate-spin" />
            <span>카테고리 메타 로딩 중...</span>
          </div>
        ) : previewError ? (
          <div className="flex items-center gap-2 py-2 text-orange-600 text-xs">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>{previewError}</span>
          </div>
        ) : !meta ? (
          <p className="text-xs text-gray-400 py-2">카테고리를 먼저 선택하세요</p>
        ) : meta.noticeCategories.length > 0 ? (
          <div className="space-y-3">
            {meta.noticeCategories.map((nc, ci) => (
              <div key={ci}>
                <div className="text-[11px] font-medium text-gray-600 mb-1.5">{nc.name}</div>
                <div className="space-y-1.5">
                  {nc.fields.map((f, fi) => {
                    const key = `${nc.name}::${f.noticeCategoryDetailName}`;
                    const editedValue = product.editedNoticeValues?.[key];
                    const val = editedValue ?? f.content;
                    const isEmpty = !val;
                    return (
                      <div key={fi} className={`flex items-start gap-2 ${isEmpty ? 'border-l-2 border-l-red-400 pl-2' : ''}`}>
                        <label className={`text-[10px] w-28 shrink-0 pt-1.5 truncate ${isEmpty ? 'text-red-600 font-medium' : 'text-gray-500'}`} title={f.noticeCategoryDetailName}>
                          {f.noticeCategoryDetailName}<span className="text-red-500">*</span>
                        </label>
                        {isEmpty ? <GoTopHint /> : (
                          <DraftTextInput
                            value={val}
                            onCommit={(v) => handleNoticeChange(key, v)}
                            className={`flex-1 px-2 py-1 border rounded text-xs focus:ring-1 focus:ring-[#E31837] outline-none ${
                              editedValue !== undefined && editedValue !== f.content ? 'border-[#E31837] bg-red-50/30' : 'border-gray-200'
                            }`}
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <span className="text-xs text-gray-400 block">고시정보 없음</span>
        )}
      </CollapsibleSection>
      </div>

      {/* ❻ 속성 */}
      <div ref={(el) => { sectionRefs.current['attr'] = el; }}>
      <CollapsibleSection
        title="속성"
        icon={<Hash className="w-3.5 h-3.5 text-teal-500" />}
        defaultOpen={true}
        badge={meta?.attributes.length ? `${meta.attributes.length}개` : undefined}
        missingCount={attrMissing > 0 ? attrMissing : undefined}
        allComplete={meta !== undefined && attrMissing === 0}
      >
        {previewLoading ? (
          <div className="flex items-center gap-2 py-3 text-gray-400 text-xs">
            <Loader2 className="w-4 h-4 animate-spin" />
            <span>카테고리 메타 로딩 중...</span>
          </div>
        ) : !meta ? (
          <p className="text-xs text-gray-400 py-2">카테고리를 먼저 선택하세요</p>
        ) : meta.attributes.length > 0 ? (
          <div className="space-y-1.5">
            {buyOptRows.length > 0 && (
              <p className="text-[11px] text-gray-500">
                {buyOptRows.map((r) => r.name).join(' · ')} 은(는) 맨 위 &quot;필수 입력&quot;에서만 입력합니다.
              </p>
            )}
            {meta.attributes.filter((attr) => !isTopHandled(attr.name)).map((attr) => {
              const editedValue = product.editedAttributeValues?.[attr.name] ?? '';
              const isEmpty = attr.required && !editedValue;

              return (
                <div key={attr.name} className={`flex items-center gap-2 ${isEmpty ? 'border-l-2 border-l-red-400 pl-2' : ''}`}>
                  <label className={`text-[10px] w-28 shrink-0 truncate ${attr.required ? (isEmpty ? 'text-red-600 font-medium' : 'text-gray-700 font-medium') : 'text-gray-500'}`} title={attr.name}>
                    {attr.name}{attr.required && <span className="text-red-500">*</span>}
                  </label>
                  {isEmpty ? (
                    // 비어 있는 필수값의 입력칸은 맨 위 한 곳에만 둔다 — 여기엔 위치만 알려 준다
                    <GoTopHint />
                  ) : (
                    <AttrControl
                      attr={attr}
                      value={editedValue}
                      required={!!attr.required}
                      onChange={(v) => handleAttributeChange(attr.name, v)}
                    />
                  )}
                  {onBulkApplyAttribute && editedValue && product.editedCategoryCode && (
                    <button
                      onClick={() => handleBulkApply(attr.name, editedValue)}
                      className="shrink-0 inline-flex items-center justify-center w-6 h-6 rounded border border-gray-200 text-gray-400 hover:text-[#E31837] hover:border-[#E31837] transition"
                      title={`동일 카테고리 선택 상품 전체에 "${attr.name}=${editedValue}" 일괄 적용`}
                    >
                      <Copy className="w-3 h-3" />
                    </button>
                  )}
                  {bulkAppliedTip?.attr === attr.name && (
                    <span className="text-[10px] text-green-600 shrink-0 whitespace-nowrap">
                      ✓ {bulkAppliedTip.count}개 적용
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <span className="text-xs text-gray-400 block">속성 없음</span>
        )}
      </CollapsibleSection>
      </div>

      {/* ── 자동 설정 항목 ── */}
      <div className="flex items-center gap-2 pt-1">
        <div className="flex-1 h-px bg-gray-200" />
        <span className="text-[10px] text-gray-400 font-medium">자동 설정 항목</span>
        <div className="flex-1 h-px bg-gray-200" />
      </div>

      {/* ❽ 배송/반품 */}
      <CollapsibleSection
        title="배송/반품"
        icon={<Truck className="w-3.5 h-3.5 text-green-600" />}
      >
        <div className="space-y-2">
          {payload ? (
            <>
              <Step1Field
                label="배송비 유형"
                value={
                  payload.deliveryChargeType === 'FREE' ? '무료배송' :
                  payload.deliveryChargeType === 'CONDITIONAL_FREE' ? '조건부 무료' : '유료배송'
                }
              />
              <Step1Field
                label="배송사"
                value={payload.deliveryCompanyCode as string || undefined}
              />
            </>
          ) : (
            <>
              <Step1Field label="배송비 유형" />
              <Step1Field label="배송사" />
            </>
          )}

          <div className="flex items-center gap-2 text-xs">
            <span className="text-gray-500 w-28 shrink-0">출고소요일</span>
            <input
              type="number"
              value={product.editedShippingDays ?? 3}
              onChange={(e) => onUpdate(product.uid, 'editedShippingDays', Number(e.target.value) || 1)}
              className="w-20 px-2 py-1.5 border border-gray-200 rounded text-xs text-right tabular-nums focus:ring-1 focus:ring-[#E31837] outline-none"
              min={1}
              max={20}
            />
            <span className="text-[10px] text-gray-400">일</span>
          </div>

          {payload ? (
            <>
              <Step1Field
                label="반품비"
                value={payload.returnCharge !== undefined ? `${Number(payload.returnCharge).toLocaleString()}원` : undefined}
              />
              <Step1Field
                label="반품지/AS"
                value={payload.afterServiceInformation as string || undefined}
              />
            </>
          ) : (
            <>
              <Step1Field label="반품비" />
              <Step1Field label="반품지/AS" />
            </>
          )}
        </div>
      </CollapsibleSection>

      {/* ❾ 기타 설정 */}
      <CollapsibleSection
        title="기타 설정"
        icon={<Settings2 className="w-3.5 h-3.5 text-gray-500" />}
      >
        <div className="space-y-2.5">
          <div className="flex items-center gap-2">
            <label className="text-xs text-gray-500 w-24 shrink-0">세금유형</label>
            <select
              value={product.editedTaxType ?? 'TAX'}
              onChange={(e) => onUpdate(product.uid, 'editedTaxType', e.target.value)}
              className={`${selectBase} border-gray-200`}
            >
              <option value="TAX">과세</option>
              <option value="FREE">면세</option>
              <option value="ZERO">영세</option>
            </select>
          </div>
          <div className="flex items-center gap-2">
            <label className="text-xs text-gray-500 w-24 shrink-0">성인전용</label>
            <select
              value={product.editedAdultOnly ?? 'EVERYONE'}
              onChange={(e) => onUpdate(product.uid, 'editedAdultOnly', e.target.value)}
              className={`${selectBase} border-gray-200`}
            >
              <option value="EVERYONE">전체</option>
              <option value="ADULT_ONLY">성인전용</option>
            </select>
          </div>
          <div className="flex items-center gap-2">
            <label className="text-xs text-gray-500 w-24 shrink-0">병행수입</label>
            <select
              value={product.editedParallelImported ?? 'NOT_PARALLEL_IMPORTED'}
              onChange={(e) => onUpdate(product.uid, 'editedParallelImported', e.target.value)}
              className={`${selectBase} border-gray-200`}
            >
              <option value="NOT_PARALLEL_IMPORTED">병행수입 아님</option>
              <option value="PARALLEL_IMPORTED">병행수입</option>
            </select>
          </div>
          <div className="flex items-center gap-2">
            <label className="text-xs text-gray-500 w-24 shrink-0">해외구매</label>
            <select
              value={product.editedOverseasPurchased ?? 'NOT_OVERSEAS_PURCHASED'}
              onChange={(e) => onUpdate(product.uid, 'editedOverseasPurchased', e.target.value)}
              className={`${selectBase} border-gray-200`}
            >
              <option value="NOT_OVERSEAS_PURCHASED">해외구매 아님</option>
              <option value="OVERSEAS_PURCHASED">해외구매</option>
            </select>
          </div>
          <div className="flex items-center gap-2">
            <label className="text-xs text-gray-500 w-24 shrink-0">바코드</label>
            <input
              type="text"
              value={product.editedBarcode ?? ''}
              onChange={(e) => onUpdate(product.uid, 'editedBarcode', e.target.value)}
              className="flex-1 px-2 py-1.5 border border-gray-200 rounded text-xs focus:ring-1 focus:ring-[#E31837] outline-none"
              placeholder="선택사항"
            />
          </div>
        </div>
      </CollapsibleSection>
    </div>
  );
}
