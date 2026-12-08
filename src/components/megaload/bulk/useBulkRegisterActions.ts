'use client';

import { useState, useCallback, useRef, useEffect, useMemo } from 'react';
import { polishDisplayName } from '@/lib/megaload/services/display-name-polish';
import { pickAndScanFolder, uploadScannedImages, uploadSingleImage, compressImage, rescanMainImages, isEligibleMainImage, ImageUploadError, type ScannedImageFile } from '@/lib/megaload/services/client-folder-scanner';
import { validateProductLocal } from '@/lib/megaload/services/product-validator';
import type {
  EditableProduct, PriceBracket, ShippingPlace, ReturnCenter,
  CategoryItem, CategoryMatchResult, PreviewProduct, BatchResult,
  CategoryMetadata, PreventionConfig, FailureDiagnostic,
} from './types';
import type { PreflightProductResult, CanaryResult, Channel } from '@/lib/megaload/types';
import type { CertPreviewResult } from '@/app/api/megaload/products/cert-preview/route';
import { isChannelSupported } from '@/lib/megaload/types';
import { DEFAULT_PREVENTION_CONFIG, DISABLED_PREVENTION_CONFIG } from '@/lib/megaload/services/item-winner-prevention';
import { isCommodityCategory } from '@/lib/megaload/services/stock-image-service';
import { computeRequiredAttrAutofillDetailed } from '@/lib/megaload/services/required-attr-autofill';
import { isValidBrand } from '@/lib/megaload/services/brand-validator';
import { addRecentPath } from './BulkStep1Settings';
import { isAgriProduct, resolveAgriWeight } from './option-candidates';
import { createClient } from '@/lib/supabase/client';
import { saveDraft, loadDraft, clearDraft } from '@/lib/megaload/bulk-draft-store';
import { catalogImage } from '@/lib/megaload/catalog-manual-import';

// 로컬 GPU(LLM) 재생성/재매칭 대상
export type LlmTask = 'display_name' | 'content' | 'options' | 'category';

// ---- 브랜드 자동 추출 (상품명에서) ----
function extractBrandFromName(name: string): string {
  if (!name) return '';
  // 1) [브랜드명] 또는 (브랜드명) 패턴
  const bracketMatch = name.match(/^[\[【\(]([^\]】\)]{2,20})[\]】\)]/);
  if (bracketMatch) return bracketMatch[1].trim();
  // 2) 첫 번째 한글 토큰 (2자 이상, 일반적 수식어 제외)
  const excludeWords = new Set(['프리미엄', '고함량', '저분자', '대용량', '초특가', '무료배송', '국내산', '수입', '특가', '할인', '정품', '당일발송']);
  const tokens = name.split(/[\s,/]+/);
  for (const token of tokens) {
    const cleaned = token.replace(/[^가-힣a-zA-Z0-9]/g, '');
    if (cleaned.length >= 2 && !excludeWords.has(cleaned) && /[가-힣a-zA-Z]/.test(cleaned)) {
      return cleaned;
    }
  }
  return '';
}

// isValidBrand 는 서버(고시정보 필러)와 기준이 같아야 해 services/brand-validator.ts 로 분리(단일 출처).

export function useBulkRegisterActions() {
  const supabase = useMemo(() => createClient(), []);
  // ★ shUserId: 상품명/시드 계산의 결정적 기반 — 브랜드명 중복 충돌 방지
  //    서버의 preventionSeed(바코드/이미지 셔플)와 동일한 식별자로 일관성 확보
  const [shUserId, setShUserId] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.user || cancelled) return;
      const { data: shUser } = await supabase
        .from('megaload_users')
        .select('id')
        .eq('profile_id', session.user.id)
        .single();
      if (!shUser || cancelled) return;
      setShUserId((shUser as Record<string, unknown>).id as string);
    })();
    return () => { cancelled = true; };
  }, [supabase]);

  const [step, setStep] = useState<1 | 2 | 3>(1);

  // ─── 전파 대상 채널 (대량등록 시 "어디에 함께 올릴지" 선택) ───
  const [connectedChannels, setConnectedChannels] = useState<Channel[]>([]);
  const [fanoutChannels, setFanoutChannels] = useState<Channel[]>([]);
  // 이번 등록에서 실제로 성공한 sh_products.id — Step3 실시간 전파 결과 패널이 폴링 대상.
  const [registeredProductIds, setRegisteredProductIds] = useState<string[]>([]);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/megaload/channels/credentials');
        if (!res.ok) return;
        const data = await res.json();
        const connected = ((data.credentials || []) as Array<{ channel: string; is_connected?: boolean }>)
          .filter((c) => c.is_connected && c.channel !== 'coupang' && isChannelSupported(c.channel as Channel))
          .map((c) => c.channel as Channel);
        if (cancelled) return;
        setConnectedChannels(connected);
        setFanoutChannels(connected); // 기본값: 연결된 채널 전부 선택(원하면 해제)
      } catch { /* 채널 조회 실패 — 전파 선택 UI만 비활성, 등록은 정상 */ }
    })();
    return () => { cancelled = true; };
  }, []);
  const toggleFanoutChannel = useCallback((ch: Channel) => {
    setFanoutChannels((prev) => prev.includes(ch) ? prev.filter((c) => c !== ch) : [...prev, ch]);
  }, []);
  const fanoutChannelsRef = useRef<Channel[]>([]);
  fanoutChannelsRef.current = fanoutChannels;

  // Step 1 state
  const [folderPaths, setFolderPaths] = useState<string[]>([]);
  const [brackets, setBrackets] = useState<PriceBracket[]>([
    { minPrice: 100, maxPrice: 5000, marginRate: 450 },
    { minPrice: 5001, maxPrice: 10000, marginRate: 240 },
    { minPrice: 10001, maxPrice: 20000, marginRate: 160 },
    { minPrice: 20001, maxPrice: 30000, marginRate: 115 },
    { minPrice: 30001, maxPrice: 50000, marginRate: 100 },
    { minPrice: 50001, maxPrice: 80000, marginRate: 90 },
    { minPrice: 80001, maxPrice: 150000, marginRate: 80 },
    { minPrice: 150001, maxPrice: 200000, marginRate: 60 },
    { minPrice: 200001, maxPrice: 300000, marginRate: 55 },
    { minPrice: 300001, maxPrice: 9999999, marginRate: 70 },
  ]);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState('');
  const [generateAiContent, setGenerateAiContent] = useState(false);
  const [includeReviewImages, setIncludeReviewImages] = useState(true);
  const [noticeOverrides, setNoticeOverrides] = useState<Record<string, string>>({});
  const [preventionConfig, setPreventionConfig] = useState<PreventionConfig>(DEFAULT_PREVENTION_CONFIG);
  const [useStockImages, setUseStockImages] = useState(false);
  const [stockImageProgress, setStockImageProgress] = useState<{ done: number; total: number } | null>(null);
  const [browsingFolder, setBrowsingFolder] = useState(false);
  const [browseProgress, setBrowseProgress] = useState<{ current: number; total: number; currentName?: string; phase?: string } | null>(null);
  const [thirdPartyImages, setThirdPartyImages] = useState<ScannedImageFile[]>([]);
  // 제3자 이미지 CDN URL 영구 저장 (localStorage)
  const [savedThirdPartyUrls, setSavedThirdPartyUrls] = useState<string[]>(() => {
    if (typeof window === 'undefined') return [];
    try {
      const saved = localStorage.getItem('megaload_thirdPartyUrls');
      return saved ? JSON.parse(saved) : [];
    } catch { return []; }
  });

  // Shipping
  const [shippingPlaces, setShippingPlaces] = useState<ShippingPlace[]>([]);
  const [returnCenters, setReturnCenters] = useState<ReturnCenter[]>([]);
  const [selectedOutbound, setSelectedOutbound] = useState('');
  const [selectedReturn, setSelectedReturn] = useState('');
  const [deliveryChargeType, setDeliveryChargeType] = useState<'FREE' | 'NOT_FREE' | 'CONDITIONAL_FREE'>('FREE');
  const [deliveryCharge, setDeliveryCharge] = useState(0);
  const [freeShipOverAmount, setFreeShipOverAmount] = useState(0);
  const [returnCharge, setReturnCharge] = useState(5000);
  const [contactNumber, setContactNumber] = useState('');
  const [loadingShipping, setLoadingShipping] = useState(false);
  const [shippingError, setShippingError] = useState('');

  // 사용자 설정 서버 저장 상태
  const [savingSettings, setSavingSettings] = useState(false);
  const [settingsSavedAt, setSettingsSavedAt] = useState<number | null>(null);
  const [settingsSaveError, setSettingsSaveError] = useState<string | null>(null);
  const [serverPrefsLoaded, setServerPrefsLoaded] = useState(false);

  // Step 2 state
  const [products, setProducts] = useState<EditableProduct[]>([]);
  const [autoMatchingProgress, setAutoMatchingProgress] = useState<{ done: number; total: number } | null>(null);
  const [autoMatchError, setAutoMatchError] = useState('');
  const [autoMatchStats, setAutoMatchStats] = useState<{ matched: number; failed: number; total: number } | null>(null);
  const [autoCategoryRetryCount, setAutoCategoryRetryCount] = useState(0);
  const [categoryFailures, setCategoryFailures] = useState<FailureDiagnostic[]>([]);
  const AUTO_CATEGORY_MAX_RETRIES = 3;
  const [certPreviewLoading, setCertPreviewLoading] = useState(false);
  /** 등록 후 서버가 알려준 인증 미반영 요약 (certWarnings) */
  const [certWarningNotice, setCertWarningNotice] = useState('');

  // Auto-fill pipeline progress
  const [titleGenProgress, setTitleGenProgress] = useState<{ done: number; total: number } | null>(null);
  const [contentGenProgress, setContentGenProgress] = useState<{ done: number; total: number } | null>(null);
  const [imageFilterProgress, setImageFilterProgress] = useState<{
    done: number; total: number; phase: 'idle' | 'running' | 'complete';
  }>({ done: 0, total: 0, phase: 'idle' });
  const [pipelineRan, setPipelineRan] = useState(false);

  // Category search
  const [categorySearchTarget, setCategorySearchTarget] = useState<string | null>(null);
  const [categoryKeyword, setCategoryKeyword] = useState('');
  const [categoryResults, setCategoryResults] = useState<CategoryItem[]>([]);
  const [searchingCategory, setSearchingCategory] = useState(false);

  // Validation
  const [validating, setValidating] = useState(false);
  // categoryMetaCache: localStorage 영속화 (7일 TTL).
  // 동일 카테고리 코드는 init-job 에 안 보내고 캐시 hit 으로 처리 → Coupang/Supabase 호출 ↓
  const [categoryMetaCache, setCategoryMetaCache] = useState<Record<string, CategoryMetadata>>(() => {
    if (typeof window === 'undefined') return {};
    try {
      const raw = window.localStorage.getItem('megaload:category-meta');
      if (!raw) return {};
      const parsed = JSON.parse(raw) as { cachedAt: number; data: Record<string, CategoryMetadata> };
      const TTL_MS = 7 * 24 * 60 * 60 * 1000;
      if (!parsed?.cachedAt || Date.now() - parsed.cachedAt > TTL_MS) return {};
      return parsed.data || {};
    } catch { return {}; }
  });
  // 변경 시 localStorage 동기화 (debounced 250ms — 빈번한 setState 폭주 보호)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const codes = Object.keys(categoryMetaCache);
    if (codes.length === 0) return;
    const timer = setTimeout(() => {
      try {
        window.localStorage.setItem(
          'megaload:category-meta',
          JSON.stringify({ cachedAt: Date.now(), data: categoryMetaCache }),
        );
      } catch { /* quota — 무시 */ }
    }, 250);
    return () => clearTimeout(timer);
  }, [categoryMetaCache]);

  // 카테고리 메타 캐시 머지 — 빈 배열로 채워진 메타가 기존 채워진 메타를 덮어쓰지 않도록 가드.
  //   validate-batch 는 attribute=[] 로 응답하고(라이브 호출 회피), preflight/init-job 은 채워서 응답.
  //   prev: { 12345: { notice: [...], attr: [...] } } + next: { 12345: { notice: [...], attr: [] } }
  //   → 가드 없으면 attr 손실, 다음 등록 때 init-job 재조회 발생.
  const mergeCategoryMeta = useCallback(
    (prev: Record<string, CategoryMetadata>, next: Record<string, CategoryMetadata> | undefined) => {
      if (!next) return prev;
      const merged: Record<string, CategoryMetadata> = { ...prev };
      for (const [code, meta] of Object.entries(next)) {
        const existing = merged[code];
        merged[code] = {
          noticeMeta: meta.noticeMeta?.length ? meta.noticeMeta : (existing?.noticeMeta || []),
          attributeMeta: meta.attributeMeta?.length ? meta.attributeMeta : (existing?.attributeMeta || []),
        };
      }
      return merged;
    },
    [],
  );

  // ─── 필수 속성 자동기입 ───────────────────────────────────────────
  // attributeMeta(16k 카테고리 캐시)가 있는 모든 상품의 editedAttributeValues 를 서버
  //   buildAttributes 와 동일 규칙으로 미리 채운다 → "필수 미입력" 거짓 차단 해소(전 카테고리).
  //   중량/용량은 상품명에서 추출되면 채우고 못 뽑으면 비워 둠(안전우선, 경고 유지).
  //   상품×카테고리 단위로 1회만 실행(autofilledAttrsRef 가드) → 사용자가 지운 값 재채움 방지·루프 방지.
  const autofilledAttrsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const updates = new Map<string, { editedAttributeValues: Record<string, string>; autoFilledUncertain: string[] }>();
    for (const p of products) {
      if (!p.editedCategoryCode) continue;
      const meta = categoryMetaCache[p.editedCategoryCode];
      if (!meta?.attributeMeta?.length) continue;
      const key = `${p.uid}:${p.editedCategoryCode}`;
      if (autofilledAttrsRef.current.has(key)) continue;
      autofilledAttrsRef.current.add(key);
      const { values: fill, uncertainEnum } = computeRequiredAttrAutofillDetailed(p, meta.attributeMeta);
      const cur = p.editedAttributeValues || {};
      const merged = { ...cur };
      let any = false;
      for (const [k, v] of Object.entries(fill)) {
        if (cur[k] === undefined && v) { merged[k] = v; any = true; } // 미설정(undefined)만 채움 — 사용자 입력·클리어 보존
      }
      // 이미 사용자가 값을 가진 속성은 "불확실"에서 제외(자동 추정값을 새로 넣은 것만 확인 대상)
      const uncertain = uncertainEnum.filter((n) => cur[n] === undefined);
      if (any || uncertain.length > 0) {
        updates.set(p.uid, { editedAttributeValues: merged, autoFilledUncertain: uncertain });
      }
    }
    if (updates.size > 0) {
      setProducts((prev) => prev.map((p) => updates.has(p.uid)
        ? { ...p, editedAttributeValues: updates.get(p.uid)!.editedAttributeValues, autoFilledUncertain: updates.get(p.uid)!.autoFilledUncertain }
        : p));
    }
  }, [products, categoryMetaCache]);

  // ── 인증(KC) 미리보기 ────────────────────────────────────────────
  // 소싱 인증번호가 등록 payload 의 어느 쿠팡 인증 항목으로 들어가는지 검수 단계에서 계산.
  // 서버가 등록과 **같은** groundCertifications 를 쓰므로 미리보기와 실제 결과가 갈리지 않는다.
  const runCertPreview = useCallback(async () => {
    const input = products
      .filter((p) => p.editedCategoryCode && Array.isArray(p.certifications) && p.certifications.length > 0)
      .map((p) => ({
        uid: p.uid,
        categoryCode: p.editedCategoryCode!,
        sourceCertifications: p.certifications,
      }));
    if (input.length === 0) return;
    setCertPreviewLoading(true);
    try {
      const res = await fetch('/api/megaload/products/cert-preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ products: input }),
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) return;
      const data = await res.json() as { results?: CertPreviewResult[] };
      const byUid = new Map((data.results || []).map((r) => [r.uid, r]));
      if (byUid.size === 0) return;
      setProducts((prev) => prev.map((p) => (byUid.has(p.uid) ? { ...p, certPreview: byUid.get(p.uid) } : p)));
    } catch {
      // 미리보기 실패는 등록을 막지 않는다 — 블록만 안 뜬다.
    } finally {
      setCertPreviewLoading(false);
    }
  }, [products]);

  // 카테고리가 바뀌면 매칭 결과도 바뀐다 → 카테고리 코드 조합이 달라질 때만 재계산.
  const certPreviewKey = products
    .filter((p) => Array.isArray(p.certifications) && p.certifications.length > 0)
    .map((p) => `${p.uid}:${p.editedCategoryCode || ''}`)
    .join('|');
  useEffect(() => {
    if (step !== 2 || !certPreviewKey) return;
    const t = setTimeout(() => void runCertPreview(), 600);
    return () => clearTimeout(t);
    // certPreviewKey 가 실제 의존성 — runCertPreview 는 products 마다 새로 생겨 넣으면 루프
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, certPreviewKey]);

  const [validationPhase, setValidationPhase] = useState<'idle' | 'local' | 'deep' | 'dryrun' | 'preupload' | 'complete'>('idle');

  // Image preupload pipeline
  const [imagePreuploadProgress, setImagePreuploadProgress] = useState<{
    total: number; done: number; phase: 'idle' | 'uploading' | 'complete' | 'error';
    /** 업로드 실패 통계 — 사용자에게 가시화 (silent fail 방지) */
    failureCount?: number;
    failureReasons?: Record<string, number>;
    sampleFailure?: string;
  }>({ total: 0, done: 0, phase: 'idle' });
  const [imagePreuploadCache, setImagePreuploadCache] = useState<Record<string, {
    mainImageUrls: string[]; detailImageUrls: string[]; reviewImageUrls: string[]; infoImageUrls: string[];
    uploadedAt?: number;
  }>>({});
  const IMAGE_CACHE_TTL_MS = 30 * 60 * 1000; // 30분
  // Ref로 최신 캐시/진행상태 참조 — useCallback 클로저 stale 문제 방지
  const imagePreuploadCacheRef = useRef(imagePreuploadCache);
  imagePreuploadCacheRef.current = imagePreuploadCache;
  const imagePreuploadProgressRef = useRef(imagePreuploadProgress);
  imagePreuploadProgressRef.current = imagePreuploadProgress;

  // Dry-Run
  const [dryRunResults, setDryRunResults] = useState<Record<string, {
    payloadPreview?: { displayCategoryCode: number; sellerProductName: string; imageCount: number; noticeCategoryCount: number; attributeCount: number; hasDetailPage: boolean; stock: number };
    missingRequiredFields?: string[];
  }>>({});

  // Preflight
  const [preflightPhase, setPreflightPhase] = useState<'idle' | 'running' | 'complete' | 'error'>('idle');
  const [preflightResults, setPreflightResults] = useState<Record<string, PreflightProductResult>>({});
  const [preflightStats, setPreflightStats] = useState<{ total: number; pass: number; fail: number; warn: number } | null>(null);
  const [preflightDurationMs, setPreflightDurationMs] = useState(0);
  const [preflightErrorReason, setPreflightErrorReason] = useState<string | null>(null);

  // Canary
  const [canaryPhase, setCanaryPhase] = useState<'idle' | 'running' | 'complete' | 'error'>('idle');
  const [canaryResult, setCanaryResult] = useState<CanaryResult | null>(null);

  // Step 3 state
  const [registering, setRegistering] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const isPausedRef = useRef(false);
  // 쿠팡 셀러 계정 차단 감지 — 첫 발견 시 남은 배치 중단 + 사용자 안내.
  // null = 미감지, string = 차단 사유 메시지 (배너에 노출)
  const [accountBlocked, setAccountBlocked] = useState<string | null>(null);
  // phase: 배치가 서버로 가기 전 단계(이미지 업로드 등)를 사용자에게 보여주는 문구.
  //  이게 없으면 첫 묶음 이미지 업로드 동안 "배치 0/N" 만 보여 멈춘 것처럼 보인다.
  const [batchProgress, setBatchProgress] = useState<{ current: number; total: number; phase?: string }>({ current: 0, total: 0 });
  const [startTime, setStartTime] = useState<number | null>(null);

  // ---- Prevention config ----
  const setPreventionEnabled = useCallback((enabled: boolean) => {
    if (enabled) {
      setPreventionConfig(DEFAULT_PREVENTION_CONFIG);
    } else {
      setPreventionConfig(DISABLED_PREVENTION_CONFIG);
    }
  }, []);

  const setSellerBrand = useCallback((brand: string) => {
    setPreventionConfig(prev => ({ ...prev, sellerBrand: brand }));
  }, []);

  const setAutoBarcodeGeneration = useCallback((v: boolean) => {
    setPreventionConfig(prev => ({ ...prev, autoBarcodeGeneration: v }));
  }, []);

  // ---- Folder path management ----
  const addFolderPath = useCallback((pathOrPaths: string) => {
    const lines = pathOrPaths.split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean);
    setFolderPaths((prev) => {
      const newPaths = [...prev];
      for (const line of lines) {
        if (!newPaths.includes(line)) {
          newPaths.push(line);
          addRecentPath(line);
        }
      }
      return newPaths;
    });
  }, []);

  const removeFolderPath = useCallback((path: string) => {
    setFolderPaths((prev) => prev.filter((p) => p !== path));
  }, []);

  // ---- Auto category matching ----
  const runAutoCategory = useCallback(async (prods: EditableProduct[], retryOnly = false) => {
    const BATCH_SIZE = 50;
    const targets = retryOnly ? prods.filter((p) => !p.editedCategoryCode) : prods;
    const total = targets.length;
    if (total === 0) return;

    setAutoMatchingProgress({ done: 0, total });
    setAutoMatchError('');
    setCategoryFailures([]);

    try {
    // ─── 사용자 학습 결과 사전 조회 — 같은 시그니처 상품은 즉시 적용 ───
    // (다음 단계의 매처 호출 전에 이미 매칭된 것은 SKIP)
    const learnedMatches = new Map<number, { code: string; path: string }>();
    try {
      const learnRes = await fetch('/api/megaload/categories/corrections', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(15_000), // 멈춤 방지 — 학습조회 실패해도 일반매칭으로 폴백
        body: JSON.stringify({ productNames: targets.map(p => p.name) }),
      });
      if (learnRes.ok) {
        const learnData = await learnRes.json() as { matches: Record<string, { code: string; path: string; hitCount: number }> };
        for (const [idxStr, m] of Object.entries(learnData.matches)) {
          learnedMatches.set(Number(idxStr), { code: m.code, path: m.path });
        }
        if (learnedMatches.size > 0) {
          console.info(`[auto-category] 학습 매핑 ${learnedMatches.size}/${total} 적용`);
          setProducts((prev) => {
            const updated = [...prev];
            for (const [idx, m] of learnedMatches) {
              const targetUid = targets[idx]?.uid;
              if (!targetUid) continue;
              const gIdx = updated.findIndex(p => p.uid === targetUid);
              if (gIdx >= 0) {
                updated[gIdx] = {
                  ...updated[gIdx],
                  editedCategoryCode: m.code,
                  editedCategoryName: m.path,
                  categoryConfidence: 1.0,
                  categorySource: 'learned',
                };
              }
            }
            return updated;
          });
        }
      }
    } catch { /* 학습 조회 실패 — 일반 매칭으로 폴백 */ }

    let matchedCount = learnedMatches.size;
    let failedCount = 0;
    const failedBatches: number[] = [];
    let allFailures: FailureDiagnostic[] = [];

    const processBatch = async (batchStart: number, batchProds: EditableProduct[], allProds: EditableProduct[]) => {
      const names = batchProds.map((p) => p.name);  // 원본 상품명으로 카테고리 매칭
      const naverCategoryIds = batchProds.map((p) => p.naverCategoryId);
      const hasNaverIds = naverCategoryIds.some(Boolean);
      const res = await fetch('/api/megaload/products/bulk-register/auto-category-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(30_000), // 배치 한 건이 매달려도 전체가 멈추지 않게
        body: JSON.stringify({
          productNames: names,
          ...(hasNaverIds ? { naverCategoryIds } : {}),
        }),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status}: ${errText.slice(0, 200)}`);
      }
      const data = await res.json() as { results: CategoryMatchResult[]; failures?: FailureDiagnostic[] };
      if (data.failures?.length) {
        allFailures = [...allFailures, ...data.failures];
      }
      // 매칭 수를 state updater 밖에서 먼저 계산 (React 18에서 updater는 렌더 시점에 실행되므로
      // updater 안에서 외부 변수를 수정하면 return 시점에 반영되지 않음)
      let batchMatched = 0;
      for (const r of data.results) {
        if (batchProds[r.index] && r.categoryCode) {
          batchMatched++;
        }
      }
      setProducts((prev) => {
        const updated = [...prev];
        for (const r of data.results) {
          const targetProduct = batchProds[r.index];
          if (!targetProduct) continue;
          const globalIdx = updated.findIndex((p) => p.uid === targetProduct.uid);
          if (globalIdx >= 0 && r.categoryCode) {
            // ★ 사용자 학습 결과는 매처가 덮어쓰지 않음 (수동 수정 보호)
            if (updated[globalIdx].categorySource === 'learned' || updated[globalIdx].categorySource === 'manual') {
              continue;
            }
            updated[globalIdx] = {
              ...updated[globalIdx],
              editedCategoryCode: r.categoryCode,
              editedCategoryName: r.categoryPath || r.categoryName || '',
              categoryConfidence: r.confidence,
              categorySource: r.source,
            };
          }
        }
        return updated;
      });
      return batchMatched;
    };

    // Main pass — 4 batches 동시 fire. 서버측 카테고리 매칭은 어댑터 차단된 상태라
    // 외부 API 영향 없음 (Tier 0/1 로컬 매칭만). 100건이면 25건×4 → 1라운드 처리.
    const BATCH_PARALLEL = 4;
    const batchStarts: number[] = [];
    for (let i = 0; i < total; i += BATCH_SIZE) batchStarts.push(i);

    let doneCount = 0;
    for (let g = 0; g < batchStarts.length; g += BATCH_PARALLEL) {
      const group = batchStarts.slice(g, g + BATCH_PARALLEL);
      const settled = await Promise.allSettled(
        group.map(async (start) => {
          const batch = targets.slice(start, start + BATCH_SIZE);
          const matched = await processBatch(start, batch, prods);
          return { start, batch, matched };
        }),
      );
      for (let k = 0; k < settled.length; k++) {
        const start = group[k];
        const r = settled[k];
        if (r.status === 'fulfilled') {
          matchedCount += r.value.matched || 0;
        } else {
          console.error(`[auto-category] Batch ${start} failed:`, r.reason);
          const batch = targets.slice(start, start + BATCH_SIZE);
          failedBatches.push(start);
          failedCount += batch.length;
        }
        doneCount += BATCH_SIZE;
      }
      setAutoMatchingProgress({ done: Math.min(doneCount, total), total });
    }

    // Retry failed batches once
    if (failedBatches.length > 0) {
      for (const batchStart of failedBatches) {
        await new Promise((r) => setTimeout(r, 500)); // backoff
        const batch = targets.slice(batchStart, batchStart + BATCH_SIZE);
        try {
          const matched = await processBatch(batchStart, batch, prods);
          matchedCount += matched || 0;
          failedCount -= batch.length;
        } catch (err) {
          console.error(`[auto-category] Retry batch ${batchStart} failed:`, err);
        }
      }
    }

    const stats = { matched: matchedCount, failed: total - matchedCount, total };
    setAutoMatchStats(stats);
    if (stats.failed > 0) {
      setAutoMatchError(`카테고리 매칭 ${stats.matched}/${stats.total} 성공 (${stats.failed}개 실패). 수동으로 지정하거나 재시도하세요.`);
    }

    // Save and log failure diagnostics
    if (allFailures.length > 0) {
      setCategoryFailures(allFailures);
      console.log(`[카테고리 매칭 실패] ${allFailures.length}개 상품:`);
      console.table(allFailures.map(f => ({
        상품명: (f.productName || '').slice(0, 30),
        토큰: (f.tokens || []).join(', '),
        점수: f.bestScore,
        실패사유: f.reason,
      })));
      console.log('[카테고리 매칭 실패 목록]', JSON.stringify(allFailures, null, 2));
    }

    } finally {
      // ★ 무슨 일이 있어도 진행상태를 해제 — 멈추면 자동 파이프라인(이미지 다양성)·프리플라이트가 영구 차단됨.
      setAutoMatchingProgress(null);
    }
  }, []);

  // Retry auto-category for unmatched products (max 3 retries, exponential backoff)
  const retryAutoCategory = useCallback(async () => {
    if (autoCategoryRetryCount >= AUTO_CATEGORY_MAX_RETRIES) {
      setAutoMatchError(`자동 카테고리 재시도 횟수 초과 (최대 ${AUTO_CATEGORY_MAX_RETRIES}회). 수동으로 지정해주세요.`);
      return;
    }
    const backoffMs = 500 * Math.pow(2, autoCategoryRetryCount);
    setAutoCategoryRetryCount((c) => c + 1);
    await new Promise((r) => setTimeout(r, backoffMs));
    runAutoCategory(products, true);
  }, [products, runAutoCategory, autoCategoryRetryCount]);

  // ---- 1단계: 쿠팡 Predict API로 카테고리 추천 (단일 상품) ----
  const fetchCategorySuggestions = useCallback(async (uid: string): Promise<CategoryItem[]> => {
    const product = products.find(p => p.uid === uid);
    if (!product) return [];
    try {
      // 쿠팡 카테고리 검색 + Predict API 동시 호출
      const name = product.name || product.editedName || '';
      const [searchRes, predictRes] = await Promise.allSettled([
        fetch(`/api/megaload/products/bulk-register/search-category?keyword=${encodeURIComponent(name.slice(0, 30))}`),
        fetch('/api/megaload/products/bulk-register/auto-category', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ productName: name }),
        }),
      ]);

      const suggestions: CategoryItem[] = [];
      // Predict API 결과 (가장 정확)
      if (predictRes.status === 'fulfilled' && predictRes.value.ok) {
        const data = await predictRes.value.json();
        if (data.categoryCode) {
          suggestions.push({ id: data.categoryCode, name: data.categoryName || '', path: data.categoryPath || '' });
        }
      }
      // 검색 API 결과 (다양한 후보)
      if (searchRes.status === 'fulfilled' && searchRes.value.ok) {
        const data = await searchRes.value.json();
        for (const item of (data.items || []).slice(0, 5)) {
          if (!suggestions.some(s => s.id === item.id)) {
            suggestions.push(item);
          }
        }
      }
      return suggestions.slice(0, 5);
    } catch { return []; }
  }, [products]);

  // ---- 2단계: 신뢰도 낮은 상품 감지 ----
  const lowConfidenceProducts = useMemo(() =>
    products.filter(p => p.selected && p.categoryConfidence < 0.9 && p.editedCategoryCode),
  [products]);

  // ---- 3단계: 오분류 일괄 재매칭 (쿠팡 Predict API 우선) ----
  const [rematchingCategory, setRematchingCategory] = useState(false);
  const rematchLowConfidence = useCallback(async () => {
    const targets = lowConfidenceProducts;
    if (targets.length === 0) return;
    setRematchingCategory(true);

    try {
      const BATCH = 10;
      for (let i = 0; i < targets.length; i += BATCH) {
        const batch = targets.slice(i, i + BATCH);
        const results = await Promise.allSettled(
          batch.map(async (p) => {
            const res = await fetch('/api/megaload/products/bulk-register/auto-category', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ productName: p.name || p.editedName, forceCoupangApi: true }),
            });
            if (!res.ok) return null;
            const data = await res.json();
            return { uid: p.uid, ...data };
          }),
        );

        setProducts(prev => prev.map(p => {
          const r = results.find(r => r.status === 'fulfilled' && r.value?.uid === p.uid);
          if (!r || r.status !== 'fulfilled' || !r.value?.categoryCode) return p;
          const v = r.value;
          // 새 결과가 기존보다 높은 신뢰도일 때만 적용
          if (v.confidence > p.categoryConfidence) {
            return {
              ...p,
              editedCategoryCode: v.categoryCode,
              editedCategoryName: v.categoryPath || v.categoryName || '',
              categoryConfidence: v.confidence,
              categorySource: 'coupang_api',
            };
          }
          return p;
        }));
      }
    } finally { setRematchingCategory(false); }
  }, [lowConfidenceProducts]);

  // ---- Stock image fetch (Pexels) ----
  const runStockImageFetch = useCallback(async (prods: EditableProduct[]) => {
    if (!useStockImages) return;

    const targets = prods.filter(p => p.editedCategoryCode && isCommodityCategory(p.editedCategoryName));
    if (targets.length === 0) return;

    setStockImageProgress({ done: 0, total: targets.length });
    await new Promise(r => setTimeout(r, 0));

    const BATCH = 20;
    let done = 0;

    // P0-3: 모든 배치 결과를 로컬에 누적한 뒤 한 번에 적용
    const allStockResults: Record<string, { stockImageUrls: string[]; stockCategoryKey?: string }> = {};

    for (let i = 0; i < targets.length; i += BATCH) {
      const batch = targets.slice(i, i + BATCH);
      try {
        const res = await fetch('/api/megaload/products/stock-images', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            products: batch.map(p => ({
              uid: p.uid,
              categoryPath: p.editedCategoryName,
              productCode: p.productCode,
            })),
            count: 5,
          }),
        });

        if (res.ok) {
          const data = await res.json() as {
            results: Record<string, { stockImageUrls: string[]; stockCategoryKey?: string }>;
            skipped: string[];
          };
          Object.assign(allStockResults, data.results);
        }
      } catch (err) {
        console.error('[stock-images] Batch failed:', err);
      }
      done += batch.length;
      setStockImageProgress({ done: Math.min(done, targets.length), total: targets.length });
    }

    // 한 번에 products + preupload cache 업데이트
    if (Object.keys(allStockResults).length > 0) {
      setProducts(prev => prev.map(p => {
        const result = allStockResults[p.uid];
        if (!result || result.stockImageUrls.length === 0) return p;

        const originalScanned = p.originalScannedMainImages || p.scannedMainImages;
        const stockScanned = result.stockImageUrls.map((url, idx) => ({
          name: `stock_${idx}.jpg`,
          objectUrl: url,
          handle: null as unknown as FileSystemFileHandle,
        }));

        return {
          ...p,
          stockMainImageUrls: result.stockImageUrls,
          stockCategoryKey: result.stockCategoryKey,
          originalScannedMainImages: originalScanned,
          scannedMainImages: stockScanned,
          mainImageCount: stockScanned.length,
        };
      }));

      setImagePreuploadCache(prev => {
        const updated = { ...prev };
        for (const [uid, result] of Object.entries(allStockResults)) {
          if (result.stockImageUrls.length > 0) {
            updated[uid] = {
              ...(updated[uid] || { detailImageUrls: [], reviewImageUrls: [], infoImageUrls: [] }),
              mainImageUrls: result.stockImageUrls,
              uploadedAt: Date.now(),
            };
          }
        }
        return updated;
      });
    }

    setStockImageProgress({ done: targets.length, total: targets.length });
  }, [useStockImages]);

  // ---- 스톡 이미지 개별 교체 (스왑 모달) ----
  const handleSwapStockImage = useCallback((uid: string, imageIndex: number, newCdnUrl: string) => {
    // 1. products 상태 업데이트 (stockMainImageUrls + scannedMainImages)
    // ★ 기존 scannedMainImages의 autoExcludeReason/Detail flag 보존
    //   (수동 제외한 이미지가 stock swap 시 사라져 등록되는 버그 방지)
    setProducts(prev => prev.map(p => {
      if (p.uid !== uid) return p;

      const urls = [...(p.stockMainImageUrls || [])];
      // imageIndex가 범위 내인 경우 교체, 아니면 추가
      if (imageIndex < urls.length) {
        urls[imageIndex] = newCdnUrl;
      } else {
        urls.push(newCdnUrl);
      }

      const prevScanned = p.scannedMainImages || [];
      const stockScanned = urls.map((url, idx) => {
        const prev = prevScanned[idx];
        return {
          name: `stock_${idx}.jpg`,
          objectUrl: url,
          handle: null as unknown as FileSystemFileHandle,
          ...(prev?.autoExcludeReason ? { autoExcludeReason: prev.autoExcludeReason } : {}),
          ...(prev?.autoExcludeDetail ? { autoExcludeDetail: prev.autoExcludeDetail } : {}),
        };
      });

      return {
        ...p,
        stockMainImageUrls: urls,
        scannedMainImages: stockScanned,
        mainImageCount: stockScanned.length,
      };
    }));

    // 2. imagePreuploadCache 업데이트
    setImagePreuploadCache(prev => {
      const cached = prev[uid];
      if (!cached) return prev;
      const mainImageUrls = [...cached.mainImageUrls];
      if (imageIndex < mainImageUrls.length) {
        mainImageUrls[imageIndex] = newCdnUrl;
      } else {
        mainImageUrls.push(newCdnUrl);
      }
      return {
        ...prev,
        [uid]: { ...cached, mainImageUrls, uploadedAt: Date.now() },
      };
    });
  }, []);

  // ---- Auto-fill pipeline: Title generation (template or AI) ----
  const runTitleGeneration = useCallback(async (prods: EditableProduct[]) => {
    const targets = prods.filter(p => p.editedCategoryCode && !p.editedDisplayProductName);
    if (!targets.length) {
      setTitleGenProgress({ done: 0, total: 0 });
      return;
    }
    setTitleGenProgress({ done: 0, total: targets.length });
    // React 배치를 끊어 UI에 0% 상태를 표시
    await new Promise(r => setTimeout(r, 0));

    // SEO 최적화 상품명 즉시 생성 (항상 실행, AI 불필요)
    // displayProductName은 SEO 최적화, sellerProductName은 "브랜드 고유번호" 유지
    {
      const { generateDisplayName } = await import('@/lib/megaload/services/display-name-generator');
      // ★ shUserId 기반 결정적 시드 — 100% 고유성 보장 (브랜드명 중복 충돌 방지)
      //   - 같은 유저: 항상 같은 상품명 (재등록 안전)
      //   - 다른 유저: UUID가 다르므로 시드 충돌 불가 → 100명이 올려도 모두 다른 이름
      //   - 서버의 preventionSeed(바코드/이미지 셔플)와 동일한 식별자 사용으로 일관성 확보
      const displaySeed = shUserId
        ? `seller_${shUserId}_${preventionConfig.sellerBrand || 'default'}`
        : (preventionConfig.enabled && preventionConfig.sellerBrand
            ? `seller_${preventionConfig.sellerBrand}`
            : `display_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);

      setProducts(prev => {
        const updated = [...prev];
        for (let i = 0; i < targets.length; i++) {
          const target = targets[i];
          const globalIdx = updated.findIndex(p => p.uid === target.uid);
          if (globalIdx >= 0) {
            // ⚠ 사용자가 자동 생성 진행 중에 직접 입력한 값은 절대 덮어쓰지 않는다.
            //   targets는 호출 시점의 snapshot — prev 시점에는 사용자가 이미 입력했을 수 있음.
            const currentDpn = updated[globalIdx].editedDisplayProductName ?? '';
            if (currentDpn.trim().length > 0) {
              // 사용자 입력 보존, sellerProductName 만 보강
              if (!updated[globalIdx].editedSellerProductName) {
                updated[globalIdx] = {
                  ...updated[globalIdx],
                  editedSellerProductName: updated[globalIdx].editedName,
                };
              }
              continue;
            }
            // 풀 브랜드명 복원 — editedBrand는 2글자 축약이라 긴 브랜드명 필터 실패
            const fullBrand = isValidBrand(target.brand) ? target.brand : extractBrandFromName(target.name);
            const generated = generateDisplayName(
              target.name,
              fullBrand,
              target.editedCategoryName,
              displaySeed,
              i,
            );
            const generatedTrim = generated.trim();
            const usedFallback = !generatedTrim;
            // 노출상품명 자동 생성이 빈 문자열로 떨어진 경우 — 어드민에 보고 (silent fallback 추적)
            // setProducts 콜백은 sync이므로 fire-and-forget dynamic import.
            if (usedFallback) {
              import('@/lib/utils/client-error-reporter')
                .then(({ reportClientError }) => {
                  reportClientError({
                    source: 'megaload/display-name-fallback',
                    level: 'warn',
                    category: 'megaload',
                    message: `노출상품명 자동 생성 실패 → 원본 100자 fallback: "${target.name.slice(0, 80)}"`,
                    context: { brand: fullBrand, category: target.editedCategoryName },
                  });
                })
                .catch(() => { /* silent */ });
            }
            // 생성 실패해서 빈 문자열 나오면 원본 sanitize 값으로 fallback (절대 빈값으로 두지 않음)
            // 카테고리 조각·라벨 찌꺼기·홍보어 도배를 걷어낸다(등록 서버와 같은 함수 — 화면 = 실제).
            const finalDpn = polishDisplayName(generatedTrim || target.name.slice(0, 100), {
              categoryPath: target.editedCategoryName, sourceName: target.name,
            });
            updated[globalIdx] = {
              ...updated[globalIdx],
              editedDisplayProductName: finalDpn,
              // 자동값과 동일한지 등록 시점에 비교해 "사용자 편집 여부" 를 판정한다.
              autoGeneratedDisplayName: finalDpn,
              editedSellerProductName: updated[globalIdx].editedName,
            };
          }
        }
        return updated;
      });
      setTitleGenProgress({ done: targets.length, total: targets.length });
    }
  }, [preventionConfig, shUserId]);

  // ---- Auto-fill pipeline: Story/content generation (template or AI) ----
  const runContentGeneration = useCallback(async (prods: EditableProduct[]) => {
    const targets = prods.filter(p =>
      p.editedCategoryCode &&
      (!p.editedStoryParagraphs || p.editedStoryParagraphs.length === 0)
    );
    if (!targets.length) {
      setContentGenProgress({ done: 0, total: 0 });
      return;
    }
    setContentGenProgress({ done: 0, total: targets.length });
    // React 배치를 끊어 UI에 0% 상태를 표시
    await new Promise(r => setTimeout(r, 0));

    // 템플릿 기반 즉시 생성 (항상 실행 — AI 불필요)
    {
      const { generateStoryV2 } = await import('@/lib/megaload/services/story-generator');
      // ★ shUserId 기반 결정적 시드 — 유저마다 다른 스토리 문장 조합 보장
      const sellerSeed = shUserId
        ? `seller_${shUserId}`
        : `seller_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

      setProducts(prev => {
        const updated = [...prev];
        for (let i = 0; i < targets.length; i++) {
          const target = targets[i];
          const globalIdx = updated.findIndex(p => p.uid === target.uid);
          if (globalIdx >= 0) {
            const story = generateStoryV2(
              target.editedDisplayProductName || target.name,
              target.editedCategoryName,
              sellerSeed,
              i,
              {
                description: target.description,
                tags: target.tags,
                brand: target.editedBrand || target.brand,
                noticeValues: target.editedNoticeValues,
                attributeValues: target.editedAttributeValues,
              },
            );
            updated[globalIdx] = {
              ...updated[globalIdx],
              editedStoryParagraphs: story.paragraphs,
              editedReviewTexts: story.reviewTexts,
              editedContentBlocks: story.contentBlocks,
            };
          }
        }
        return updated;
      });
      setContentGenProgress({ done: targets.length, total: targets.length });
    }
    // 이전: AI fallback 경로 (generate-content-batch 호출) — early return 으로 도달 불가했던 dead code 제거.
    //   템플릿(generateStoryV2)이 항상 실행되므로 AI 호출 없음. OpenAI 비용 0.
  }, [shUserId]);

  // ---- Auto-fill pipeline trigger: after category matching completes ----
  const productsRef = useRef<EditableProduct[]>(products);
  productsRef.current = products;
  // 한번에 준비(handlePrepareAll)가 자동 파이프라인 완료를 기다리는 용도 — 렌더마다 최신값
  const autoMatchingProgressRef = useRef(autoMatchingProgress);
  autoMatchingProgressRef.current = autoMatchingProgress;
  const imageFilterProgressRef = useRef(imageFilterProgress);
  imageFilterProgressRef.current = imageFilterProgress;
  const titleGenProgressRef = useRef(titleGenProgress);
  titleGenProgressRef.current = titleGenProgress;
  const contentGenProgressRef = useRef(contentGenProgress);
  contentGenProgressRef.current = contentGenProgress;

  // ---- 로컬 GPU 워커로 대표 썸네일 일괄 재생성 ----
  const [thumbnailRegen, setThumbnailRegen] = useState<
    { total: number; done: number; error: number; running: boolean; message?: string } | null
  >(null);

  /** 워커가 다운로드 가능한 http URL 확보 (preupload 캐시 우선, 없으면 업로드) */
  const resolveRepImageUrl = useCallback(async (p: EditableProduct): Promise<string | null> => {
    const cached = imagePreuploadCacheRef.current[p.uid]?.mainImageUrls?.[0];
    if (cached && /^https?:\/\//i.test(cached)) return cached;
    const rep = p.scannedMainImages?.[0];
    if (!rep) return null;
    if (rep.objectUrl && /^https?:\/\//i.test(rep.objectUrl)) return rep.objectUrl;
    let blob: Blob | null = null;
    if (rep.handle) { try { blob = await rep.handle.getFile(); } catch { /* ignore */ } }
    if (!blob && rep.objectUrl) { try { blob = await (await fetch(rep.objectUrl)).blob(); } catch { /* ignore */ } }
    if (!blob) return null;
    const compressed = await compressImage(blob);
    return uploadSingleImage(compressed, rep.name || `${p.productCode || p.uid}.jpg`);
  }, []);

  const handleBulkRegenerateThumbnails = useCallback(async (uids: string[], mode: 'cutout' | 'regenerate' = 'cutout') => {
    const targets = productsRef.current.filter(p => uids.includes(p.uid));
    if (targets.length === 0) return;
    const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
    setThumbnailRegen({ total: targets.length, done: 0, error: 0, running: true, message: '이미지 준비 중...' });

    // 1) 워커가 받을 http URL 확보 (필요 시 업로드)
    const jobs: { sourceUrl: string; productCode?: string; label: string; prompt?: string }[] = [];
    for (const p of targets) {
      try {
        const url = await resolveRepImageUrl(p);
        if (!url) continue;
        // 재생성: 상품명 기반 프롬프트로 SDXL 변형(drift) 억제 — 범용 프롬프트보다 자연스러움.
        const regenPrompt = mode === 'regenerate'
          ? `a single ${p.editedDisplayProductName || p.editedName || p.editedCategoryName || 'product'}, front-facing straight-on view (camera directly facing the product front, no tilt, no angle), the product enlarged and centered to fill most of the frame, isolated on a pure white background, clean e-commerce studio thumbnail, photorealistic, sharp focus, soft even lighting, only one product, no other objects, no clutter, no hands, no text overlay`
          : undefined;
        jobs.push({ sourceUrl: url, productCode: p.productCode, label: p.uid, ...(regenPrompt ? { prompt: regenPrompt } : {}) });
      } catch { /* skip */ }
    }
    if (jobs.length === 0) {
      setThumbnailRegen({ total: targets.length, done: 0, error: targets.length, running: false, message: '재생성할 대표이미지를 찾지 못했습니다.' });
      return;
    }

    // 2) enqueue
    setThumbnailRegen({ total: jobs.length, done: 0, error: 0, running: true, message: `${jobs.length}건 큐 등록 중...` });
    let batchId: string;
    try {
      const res = await fetch('/api/megaload/products/thumbnail-jobs/enqueue', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobs, mode }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '큐 등록 실패');
      batchId = data.batchId;
    } catch (e) {
      setThumbnailRegen({ total: jobs.length, done: 0, error: jobs.length, running: false, message: e instanceof Error ? e.message : '큐 등록 실패' });
      return;
    }

    // 3) 워커 연결 확인 — 꺼져 있어도 잡은 큐에 남으니, 안내만 다르게
    let workerOnline = false;
    try {
      const ws = await fetch('/api/megaload/products/thumbnail-jobs/worker-status');
      workerOnline = ws.ok ? !!(await ws.json()).online : false;
    } catch { /* ignore */ }

    // 4) 폴링 — done 잡은 즉시 대표이미지 교체
    setThumbnailRegen({
      total: jobs.length, done: 0, error: 0, running: true,
      message: workerOnline
        ? 'AI가 처리 중입니다...'
        : '워커가 감지되지 않습니다 — 데스크톱 앱을 켜면 자동으로 처리됩니다 (큐에 등록됨)',
    });
    const applied = new Set<string>();
    const deadline = Date.now() + 30 * 60 * 1000;
    while (Date.now() < deadline) {
      await sleep(1500);
      let data: { counts?: Record<string, number>; jobs?: { label?: string; status: string; result_url?: string }[] };
      try {
        const res = await fetch(`/api/megaload/products/thumbnail-jobs?batchId=${batchId}`);
        if (!res.ok) continue;
        data = await res.json();
      } catch { continue; }
      for (const j of data.jobs || []) {
        if (j.status === 'done' && j.result_url && j.label && !applied.has(j.label)) {
          applied.add(j.label);
          handleSwapStockImage(j.label, 0, j.result_url);
        }
      }
      const done = data.counts?.done || 0;
      const error = data.counts?.error || 0;
      const running = (done + error) < jobs.length;
      setThumbnailRegen({ total: jobs.length, done, error, running, message: running ? undefined : '완료' });
      if (!running) break;
    }
  }, [resolveRepImageUrl, handleSwapStockImage]);

  // ─── LLM 재생성/재매칭 (로컬 GPU 워커) ──────────────────────────────
  // 노출상품명·상세글·옵션수량·카테고리를 잡 큐(megaload_llm_jobs)로 보내고,
  // 도우미(Ollama/임베딩)가 처리한 결과를 폴링해 해당 필드에 반영. 되돌리기 1단계 지원.
  const [llmRegen, setLlmRegen] = useState<
    { total: number; done: number; error: number; running: boolean; message?: string } | null
  >(null);
  const [llmCanUndo, setLlmCanUndo] = useState(false);
  const llmUndoRef = useRef<Record<string, Partial<EditableProduct>>>({});

  const buildLlmInput = useCallback((p: EditableProduct): Record<string, unknown> => {
    const features = [
      ...(p.tags || []),
      ...(p.editedAttributeValues ? Object.entries(p.editedAttributeValues).map(([k, v]) => `${k}: ${v}`) : []),
    ].filter(Boolean).slice(0, 12);
    return {
      originalName: p.name || p.editedName,
      displayName: p.editedDisplayProductName || '',
      brand: p.editedBrand || p.brand || '',
      categoryPath: p.editedCategoryName || '',
      features,
      description: (p.description || '').slice(0, 600),
      seed: `${shUserId || 'seed'}_${p.uid}`,
    };
  }, [shUserId]);

  const applyLlmResult = useCallback((uid: string, task: LlmTask, result: Record<string, unknown> | null) => {
    if (!result) return;
    setProducts(prev => prev.map(p => {
      if (p.uid !== uid) return p;
      if (task === 'display_name' && result.displayName) {
        return { ...p, editedDisplayProductName: String(result.displayName).slice(0, 100) };
      }
      if (task === 'content' && Array.isArray(result.blocks)) {
        return {
          ...p,
          editedStoryParagraphs: Array.isArray(result.paragraphs) ? (result.paragraphs as string[]) : p.editedStoryParagraphs,
          editedContentBlocks: result.blocks as EditableProduct['editedContentBlocks'],
        };
      }
      if (task === 'options' && Array.isArray(result.options)) {
        const merged: Record<string, string> = { ...(p.editedAttributeValues || {}) };
        let weight: string | undefined;
        for (const o of result.options as { name?: string; value?: string; unit?: string }[]) {
          if (!o?.name || !o?.value) continue;
          const v = o.unit ? `${o.value}${o.unit}` : String(o.value);
          merged[o.name] = v;
          if (!weight && /중량|용량|수량|무게|g|kg|ml|리터|정|개|매|팩|포/.test(`${o.name}${o.unit || ''}`)) weight = v;
        }
        return { ...p, editedAttributeValues: merged, ...(weight ? { editedAgriWeight: weight } : {}) };
      }
      if (task === 'category' && result.categoryCode) {
        return {
          ...p,
          editedCategoryCode: String(result.categoryCode),
          editedCategoryName: result.categoryPath ? String(result.categoryPath) : p.editedCategoryName,
          categoryConfidence: typeof result.confidence === 'number' ? result.confidence : p.categoryConfidence,
          categorySource: 'embed',
          categoryReviewed: false,
        };
      }
      return p;
    }));
  }, []);

  const regenerateLlm = useCallback(async (targets: { uid: string; tasks: LlmTask[] }[]) => {
    const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
    const jobs: { label: string; taskType: LlmTask; input: Record<string, unknown> }[] = [];
    const undo: Record<string, Partial<EditableProduct>> = {};
    for (const t of targets) {
      const p = productsRef.current.find(x => x.uid === t.uid);
      if (!p) continue;
      // 되돌리기 스냅샷 — 영향 필드 백업(최초 1회)
      undo[t.uid] = {
        editedDisplayProductName: p.editedDisplayProductName,
        editedStoryParagraphs: p.editedStoryParagraphs,
        editedContentBlocks: p.editedContentBlocks,
        editedAttributeValues: p.editedAttributeValues,
        editedAgriWeight: p.editedAgriWeight,
        editedCategoryCode: p.editedCategoryCode,
        editedCategoryName: p.editedCategoryName,
        categoryConfidence: p.categoryConfidence,
        categorySource: p.categorySource,
      };
      for (const task of t.tasks) {
        jobs.push({ label: `${t.uid}:${task}`, taskType: task, input: buildLlmInput(p) });
      }
    }
    if (jobs.length === 0) return;
    llmUndoRef.current = undo;
    setLlmCanUndo(false);
    setLlmRegen({ total: jobs.length, done: 0, error: 0, running: true, message: '작업 큐 등록 중...' });

    let batchId: string;
    try {
      const res = await fetch('/api/megaload/products/llm-jobs/enqueue', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobs }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '큐 등록 실패');
      batchId = data.batchId;
    } catch (e) {
      setLlmRegen({ total: jobs.length, done: 0, error: jobs.length, running: false, message: e instanceof Error ? e.message : '큐 등록 실패' });
      return;
    }

    let workerOnline = false;
    try {
      const ws = await fetch('/api/megaload/products/thumbnail-jobs/worker-status');
      workerOnline = ws.ok ? !!(await ws.json()).online : false;
    } catch { /* ignore */ }
    setLlmRegen({
      total: jobs.length, done: 0, error: 0, running: true,
      message: workerOnline
        ? 'AI가 처리 중입니다...'
        : '메가로드 도우미가 감지되지 않습니다 — 데스크톱 앱을 켜면 자동 처리됩니다 (큐 등록됨).',
    });

    const applied = new Set<string>();
    const deadline = Date.now() + 30 * 60 * 1000;
    while (Date.now() < deadline) {
      await sleep(800);   // LLM 결과 폴링 — 생성이 빠르므로 0.8초로 촘촘히(체감 속도↑)
      let data: { counts?: Record<string, number>; jobs?: { label?: string; status: string; result?: Record<string, unknown> }[] };
      try {
        const res = await fetch(`/api/megaload/products/llm-jobs?batchId=${batchId}`);
        if (!res.ok) continue;
        data = await res.json();
      } catch { continue; }
      for (const j of data.jobs || []) {
        if (j.status === 'done' && j.result && j.label && !applied.has(j.label)) {
          applied.add(j.label);
          const [uid, task] = String(j.label).split(':');
          applyLlmResult(uid, task as LlmTask, j.result);
          setLlmCanUndo(true);
        }
      }
      const done = data.counts?.done || 0;
      const error = data.counts?.error || 0;
      const running = (done + error) < jobs.length;
      setLlmRegen({ total: jobs.length, done, error, running, message: running ? undefined : '완료' });
      if (!running) break;
    }
  }, [buildLlmInput, applyLlmResult]);

  const undoLastLlmRegen = useCallback(() => {
    const undo = llmUndoRef.current;
    if (!undo || Object.keys(undo).length === 0) return;
    setProducts(prev => prev.map(p => (undo[p.uid] ? { ...p, ...undo[p.uid] } : p)));
    setLlmCanUndo(false);
    setLlmRegen(null);
  }, []);

  useEffect(() => {
    if (autoMatchingProgress === null && autoMatchStats && !pipelineRan && step === 2) {
      setPipelineRan(true);
      (async () => {
        const latest = productsRef.current;
        console.info(`[auto-pipeline] 시작: ${latest.length}개 상품`);

        // ========== 순차 파이프라인 (UI 응답성 최우선) ==========
        // 각 step을 try/catch 로 감싸 silent fail 방지 — 한 step 실패해도 다음 step 진행.
        // 이전: IIFE 내 throw → unhandled rejection → 진행 상태바가 영원히 '대기'에 멈춤.

        // Step 1. 상품명 생성 — 즉시 완료 (템플릿 기반, <100ms)
        try {
          await runTitleGeneration(latest);
        } catch (e) {
          console.error('[auto-pipeline] Step 1 (상품명) 실패:', e);
        }
        await new Promise(r => setTimeout(r, 50));

        // Step 2. 상세페이지 생성 — 즉시 완료 (템플릿 기반, <100ms)
        try {
          await runContentGeneration(productsRef.current);
        } catch (e) {
          console.error('[auto-pipeline] Step 2 (상세페이지) 실패:', e);
        }
        await new Promise(r => setTimeout(r, 50));

        // Step 3 + 3.7 — 이미지 분석 파이프라인 (실패해도 진행 상태바를 'complete'로
        // 강제 갱신하여 UI가 '대기'에 멈추지 않도록 함)
        console.info('[auto-pipeline] Step 3 (대표이미지 선정) 진입');
        try {
        // Step 3. 대표이미지 선정
        // main_images 폴더의 모든 이미지를 스코어링하여 누끼 우선 정렬
        {
          const { filterAndScoreMainImages, clearHistogramCache, clearAnalysisCache } = await import('@/lib/megaload/services/image-quality-scorer');
          const { ensureObjectUrl, rescanMainImages: rescanMainImagesFn } = await import('@/lib/megaload/services/client-folder-scanner');
          type AutoExcludeReason = import('@/lib/megaload/services/client-folder-scanner').AutoExcludeReason;
          // 새 파이프라인 시작 — 이전 사이클의 캐시 비움 (히스토그램 + 분석 결과)
          clearHistogramCache();
          clearAnalysisCache();

          // ★ 워커풀 예열(pre-warm): Step 3.7(다양성 분석)에서 처음 쓰지만, 여기서 미리
          //   spawn 해두면 워커 생성 + 모듈 번들 로드(콜드스타트)가 Step 3 대표이미지 선정과
          //   겹쳐 끝나, 3.7 진입 시 즉시 분석 시작 → 콜드스타트 지연 제거. 로컬 CPU만 사용.
          import('@/lib/megaload/services/image-analysis-pool')
            .then(({ imageAnalysisPool }) => imageAnalysisPool.init())
            .catch(() => { /* 예열 실패해도 3.7에서 재시도(idempotent) */ });

          // ★ Step 3a: main_images 자동 리스캔 (코드 업데이트 후 누락 이미지 복구)
          // dirHandle이 있으면 현재 코드의 패턴으로 다시 스캔
          let rescanCount = 0;
          for (let idx = 0; idx < latest.length; idx++) {
            const p = latest[idx];
            if (p.productDirHandle) {
              try {
                const rescanned = await rescanMainImagesFn(p.productDirHandle);
                // ★ rescan 은 main_images 만 봄. review-promoted 분리해서 보존.
                const existing = p.scannedMainImages ?? [];
                const existingNonPromoted = existing.filter(img => img.promotedFromReview === undefined);
                const existingPromoted = existing.filter(img => img.promotedFromReview !== undefined);
                if (rescanned.length > existingNonPromoted.length) {
                  rescanCount++;
                  const merged = [...rescanned, ...existingPromoted];
                  latest[idx] = { ...p, scannedMainImages: merged, mainImageCount: merged.length };
                }
              } catch { /* dirHandle 만료 시 기존 유지 */ }
            }
          }
          if (rescanCount > 0) {
            console.info(`[image-rescan] ${rescanCount}개 상품의 main_images 리스캔 완료 (누락 이미지 복구)`);
            setProducts([...latest]);
            await new Promise(r => setTimeout(r, 50));
          }

          const filterTotal = latest.length;
          setImageFilterProgress({ done: 0, total: filterTotal, phase: 'running' });
          await new Promise(r => setTimeout(r, 0));

          type ScoringResult = { index: number; score: import('@/lib/megaload/services/image-quality-scorer').ImageScore; filtered: boolean }[] | null;
          const scoringResults: ScoringResult[] = new Array(latest.length).fill(null);
          const usedReview: boolean[] = new Array(latest.length).fill(false);
          // 상품 인덱스 → (이미지 origIdx → 자동제외 사유)
          const autoExcludeMaps: Map<number, AutoExcludeReason>[] = Array.from({ length: latest.length }, () => new Map());
          const MAX_REVIEW_CANDIDATES = 20;

          // 자동 제외는 "명백한 쓰레기"(빈 이미지·텍스트 배너·글자판·홍보배너)만 대상으로 한다.
          // 점수 저하/색상 outlier 기반 제외는 정상 사진을 잘못 배제했던 이력이 있어 폐기 —
          // 정상 사진은 전부 등록하고, 대표는 점수 최고 사진 자동 승격으로만 결정한다.

          // Step 3 메인 스코어링 — 상품별 병렬 처리 (6개 동시)
          // Canvas 동시성은 IMAGE_CONCURRENCY 로 내부 제한.
          // 외부 워커 6개 × 내부 6 = 최대 36 동시 캔버스 — 모던 브라우저(Chrome/Edge) 메모리 안전 범위.
          const SCORE_PRODUCT_PARALLEL = 6;
          let nextScoreIdx = 0;

          const processMainScoring = async (idx: number): Promise<void> => {
            const p = latest[idx];
            let usedMainImages = false;

            // 1순위: 메인이미지 — 있으면 무조건 사용 (누끼 보호)
            // ★ main_images 폴더의 이미지는 절대 리뷰이미지로 교체하지 않음
            // 스코어링은 정렬(누끼 우선)용으로만 사용, 하드필터 결과 무시
            if (p.scannedMainImages && p.scannedMainImages.length > 0) {
              usedMainImages = true;  // ← 무조건 true
              console.info(`[image-pipeline] ${p.productCode}: scannedMainImages=${p.scannedMainImages.length}장 (${p.scannedMainImages.map(m => m.name).join(', ')})`);
              const validEntries: { origIdx: number; url: string }[] = [];
              for (let j = 0; j < p.scannedMainImages.length; j++) {
                const url = p.scannedMainImages[j].objectUrl;
                if (url) validEntries.push({ origIdx: j, url });
              }
              console.info(`[image-pipeline] ${p.productCode}: objectUrl 있음=${validEntries.length}장, 없음=${p.scannedMainImages.length - validEntries.length}장`);
              if (validEntries.length > 1) {
                try {
                  const urls = validEntries.map(e => e.url);
                  const scores = await filterAndScoreMainImages(urls);
                  // 스코어링 결과는 정렬용으로만 저장 (하드필터 무시)
                  scoringResults[idx] = scores.map(s => ({
                    ...s,
                    index: validEntries[s.index].origIdx,
                  }));
                  console.info(`[image-pipeline] ${p.productCode}: 스코어 결과 = ${scores.slice(0, 5).map(s => `${p.scannedMainImages![validEntries[s.index].origIdx]?.name}=${s.score.overall.toFixed(1)}${s.score.hardFilterReason ? `(${s.score.hardFilterReason})` : ''}`).join(', ')}`);

                  // ─── 자동 제외 — "명백한 쓰레기" 이미지만 ───
                  // 빈 이미지 / 텍스트 배너 / 글자판 / 홍보배너만 등록에서 제외한다.
                  // ★ low_score / color_outlier / unrelated_to_main 은 더 이상 제외하지 않음:
                  //   정상 사진은 전부 등록하고, 대표(1번)는 아래 setProducts에서
                  //   "점수 최고 사진"으로 자동 승격하는 방식으로만 결정한다.
                  // ★ 모델얼굴(skin_tone)·컬러배경(colored_background)도 제외 대상 아님 —
                  //   리스트엔 남기고 대표 자리만 점수로 밀려나게 한다.
                  const reasonMap = autoExcludeMaps[idx];
                  const GARBAGE_REASONS = new Set<string>([
                    'empty_image', 'text_banner', 'text_only_image', 'promotional_image',
                  ]);
                  for (const s of scores) {
                    const origIdx = validEntries[s.index].origIdx;
                    const r = s.score.hardFilterReason;
                    if (r && GARBAGE_REASONS.has(r)) {
                      reasonMap.set(origIdx, 'hard_filter');
                    }
                  }

                  if (reasonMap.size > 0) {
                    const summary = Array.from(reasonMap.entries())
                      .map(([i, r]) => `#${i}=${r}`)
                      .join(', ');
                    console.info(`[auto-exclude] ${p.productCode}: ${reasonMap.size}장 자동 제외 표시 — ${summary}`);
                  }
                } catch (e) {
                  console.warn(`[image-pipeline] ${p.productCode}: 스코어링 실패`, e);
                }
              }
            } else {
              console.info(`[image-pipeline] ${p.productCode}: scannedMainImages 없음 → 리뷰 폴백`);
            }

            // 2순위: 기존 대표이미지 부적합/없음 → 리뷰 이미지 폴백 (지재권 보호)
            if (!usedMainImages && p.scannedReviewImages && p.scannedReviewImages.length > 0) {
              const candidates = p.scannedReviewImages.slice(0, MAX_REVIEW_CANDIDATES);
              const validEntries: { origIdx: number; url: string }[] = [];
              for (let j = 0; j < candidates.length; j++) {
                const url = await ensureObjectUrl(candidates[j]);
                if (url) validEntries.push({ origIdx: j, url });
              }
              if (validEntries.length > 0) {
                try {
                  const urls = validEntries.map(e => e.url);
                  const scores = await filterAndScoreMainImages(urls);
                  const passed = scores.filter(s => !s.filtered);
                  if (passed.length > 0) {
                    scoringResults[idx] = scores.map(s => ({
                      ...s,
                      index: validEntries[s.index].origIdx,
                    }));
                    usedReview[idx] = true;
                  }
                } catch { /* skip */ }
              }
            }

          };

          // 워커 풀 실행
          let scoreCompleted = 0;
          const scoreWorker = async () => {
            while (true) {
              const idx = nextScoreIdx++;
              if (idx >= latest.length) return;
              try { await processMainScoring(idx); }
              catch (e) { console.warn(`[image-pipeline] 상품 ${idx} 스코어링 실패`, e); }
              scoreCompleted++;
              if (scoreCompleted % 5 === 0 || scoreCompleted === latest.length) {
                setImageFilterProgress(prev => ({ ...prev, done: scoreCompleted }));
                await new Promise(r => setTimeout(r, 0));
              }
            }
          };
          await Promise.all(
            Array.from({ length: Math.min(SCORE_PRODUCT_PARALLEL, latest.length) }, () => scoreWorker()),
          );

          // setProducts — 스코어링 결과 적용
          setProducts(prev => prev.map((p, i) => {
            const scores = scoringResults[i];
            const reasonMap = autoExcludeMaps[i];

            // origIdx 기준으로 ScannedImageFile에 사유 태깅
            // ★ 사용자 수동 제외(autoExcludeDetail==='manual')는 절대 덮어쓰지 않음
            //   (수동 제외가 자동 파이프라인 재실행 시 사라져 등록되는 버그 방지)
            const tagReason = (img: ScannedImageFile, origIdx: number): ScannedImageFile => {
              if (img.autoExcludeDetail === 'manual') return img;
              const reason = reasonMap.get(origIdx);
              if (!reason) {
                // 기존에 자동 사유가 있었으면 클리어 (재스캔 케이스)
                if (img.autoExcludeReason) {
                  const { autoExcludeReason: _r, autoExcludeDetail: _d, ...rest } = img;
                  return rest;
                }
                return img;
              }
              return { ...img, autoExcludeReason: reason };
            };

            if (usedReview[i] && scores && scores.length > 0) {
              // 리뷰 이미지 → 대표사진 교체 (메인이미지가 없을 때만)
              const passed = scores.filter(s => !s.filtered);
              const surviving = passed.length > 0 ? passed : [scores[0]];
              console.info(
                `[review→main] ${p.productCode}: 리뷰 ${surviving.length}장 선정 (${surviving.slice(0, 3).map(s => `#${s.index}=${s.score.overall.toFixed(1)}`).join(', ')})`,
              );
              const newMain = surviving.map(s => p.scannedReviewImages![s.index]).slice(0, 10);
              return { ...p, scannedMainImages: newMain, mainImageCount: newMain.length };
            }

            if (!scores || scores.length === 0) {
              // 스코어 없어도 reasonMap이 있으면 태깅만 적용
              if (reasonMap.size > 0 && p.scannedMainImages) {
                const tagged = p.scannedMainImages.map((img, j) => tagReason(img, j));
                return { ...p, scannedMainImages: tagged };
              }
              return p;
            }
            if (!p.scannedMainImages || p.scannedMainImages.length <= 1) return p;

            // 사용자가 수동으로 재정렬한 상품은 스코어 재정렬 건너뜀 (대표이미지 사용자 선택 보호)
            if (p.mainImageManuallyReordered) {
              console.info(`[image-score] ${p.productCode}: 사용자 수동 재정렬 상품 — 스코어 재정렬 건너뜀`);
              // 재정렬은 건너뛰지만 자동 제외 사유 태깅은 적용
              if (reasonMap.size > 0) {
                const tagged = p.scannedMainImages.map((img, j) => tagReason(img, j));
                return { ...p, scannedMainImages: tagged };
              }
              return p;
            }

            // ─── 대표(index 0) 자동 승격 (품질 × 지재권 안전도) ───
            // 폴더 첫 파일 고정을 폐기하고, "품질 × 안전도 최고 사진"을 대표(1번)로 자동 승격한다.
            // ★ 사진은 하나도 삭제하지 않음 — 순서만 재배치 (전자동: 사람이 폴더 정렬 안 해도 됨).
            //   · 자동 제외(쓰레기) 표시 사진 → 맨 뒤로 가라앉힘 (등록 시 어차피 필터됨)
            //   · rank = overall × safetyFactor (워터마크·모델얼굴·문구·인포그래픽이면 안전도↓ → 대표에서 밀림)
            //   · safetyFactor = 0.4 + 0.6×(safety/100) — 위험 사진도 완전 0은 아니라, 다 위험하면 그중 최선이 대표
            const taggedScored = scores.map(s => {
              const safety = s.score.safety ?? 100;
              const safetyFactor = 0.4 + 0.6 * (safety / 100);
              return {
                img: tagReason(p.scannedMainImages![s.index], s.index),
                origIdx: s.index,
                rank: s.score.overall * safetyFactor,
                safety,
                risks: s.score.safetyRisks,
              };
            });
            taggedScored.sort((a, b) => {
              const ax = a.img.autoExcludeReason ? 1 : 0;
              const bx = b.img.autoExcludeReason ? 1 : 0;
              if (ax !== bx) return ax - bx;     // 쓰레기 표시는 뒤로
              return b.rank - a.rank;             // 품질 × 안전도 결합 점수 내림차순
            });
            const orderedImages = taggedScored.map(t => t.img);
            // 스코어가 없는 이미지(objectUrl 없음 등)는 원래 순서로 뒤에 보존 (삭제 방지)
            const scoredIdxSet = new Set(scores.map(s => s.index));
            const unscoredImages = p.scannedMainImages
              .map((img, j) => ({ img, j }))
              .filter(({ j }) => !scoredIdxSet.has(j))
              .map(({ img, j }) => tagReason(img, j));
            const finalImages = [...orderedImages, ...unscoredImages].slice(0, 10);

            // ─── 안전망: 자동 제외가 "전부"를 덮으면 대표 1장은 살린다 ───
            // 스코어러가 모든 사진을 hard_filter 로 찍으면 등록 시 메인 0장이 되어
            // "이상한 대표 + 나머지 전부 삭제"처럼 보이는 사고가 난다. 이미 품질×안전도
            // 순으로 정렬돼 finalImages[0] = 그중 최선이므로, 이 1장만 자동제외를 해제한다.
            // ★ 수동 제외(autoExcludeDetail==='manual')는 절대 건드리지 않음.
            const everyAutoExcluded = finalImages.length > 0
              && finalImages.every(img => img.autoExcludeReason && img.autoExcludeDetail !== 'manual');
            if (everyAutoExcluded) {
              const { autoExcludeReason: _ar, autoExcludeDetail: _ad, ...revived } = finalImages[0];
              finalImages[0] = revived;
              reasonMap.delete(taggedScored[0]?.origIdx);  // 재태깅/세션복원 일관성
              console.warn(`[image-score] ${p.productCode}: 전 사진 자동제외 감지 → 대표 1장(${revived.name}) 강제 보존`);
            }
            const rep = taggedScored[0];
            console.info(
              `[image-score] ${p.productCode}: 대표=자동승격(${finalImages[0]?.name}, 안전도=${rep?.safety ?? '-'}${rep?.risks?.length ? `, 위험=${rep.risks.join('/')}` : ''}), 총 ${finalImages.length}장 보존, 자동제외표시=${reasonMap.size}장`,
            );
            return { ...p, scannedMainImages: finalImages, mainImageCount: finalImages.length };
          }));

          setImageFilterProgress({ done: filterTotal, total: filterTotal, phase: 'complete' });
          await new Promise(r => setTimeout(r, 50));

          // Step 3.5. 자동 크롭: 대표이미지(index 0) 점유율이 낮으면 바운딩박스 기준 크롭
          {
            const { autoCropToFill } = await import('@/lib/megaload/services/image-quality-scorer');

            const latestForCrop = productsRef.current;
            const cropResults: Map<number, string> = new Map();

            // 자동 크롭도 병렬 처리 (5개 동시) — 메인 이미지 1장씩만 처리하므로 메모리 안전
            const CROP_PARALLEL = 5;
            let nextCropIdx = 0;
            let cropDone = 0;
            const cropWorker = async () => {
              while (true) {
                const idx = nextCropIdx++;
                if (idx >= latestForCrop.length) return;
                const p = latestForCrop[idx];
                const mainImg = p.scannedMainImages?.[0];
                const url = mainImg?.objectUrl;
                if (url) {
                  try {
                    const result = await autoCropToFill(url);
                    if (result.cropped) {
                      cropResults.set(idx, result.url);
                      console.info(
                        `[auto-crop] ${p.productCode}: 점유율 ${(result.oldRatio * 100).toFixed(0)}%→${(result.newRatio * 100).toFixed(0)}%`,
                      );
                    }
                  } catch { /* skip */ }
                }
                cropDone++;
                if (cropDone % 10 === 0) await new Promise(r => setTimeout(r, 0));
              }
            };
            await Promise.all(
              Array.from({ length: Math.min(CROP_PARALLEL, latestForCrop.length) }, () => cropWorker()),
            );

            if (cropResults.size > 0) {
              setProducts(prev => prev.map((p, i) => {
                const newUrl = cropResults.get(i);
                if (!newUrl || !p.scannedMainImages || p.scannedMainImages.length === 0) return p;

                const updated = [...p.scannedMainImages];
                updated[0] = { ...updated[0], objectUrl: newUrl };
                return { ...p, scannedMainImages: updated };
              }));
              console.info(`[auto-crop] ${cropResults.size}개 상품 대표이미지 크롭 완료`);
            }
          }

          // Step 3.7. 상세/리뷰 이미지 다양성 기반 자동 선택
          {
            const { selectDiverseImages, detectDuplicateImages, filterDetailPageImages } = await import('@/lib/megaload/services/image-quality-scorer');
            const { imageAnalysisPool } = await import('@/lib/megaload/services/image-analysis-pool');
            // 워커풀 초기화 (idempotent)
            imageAnalysisPool.init();
            const useWorkerPool = imageAnalysisPool.isAvailable();
            // 워커 미사용이면 전 분석이 메인스레드에서 돌아 UI 프리즈 → 눈에 띄게 warn 으로 알림.
            if (useWorkerPool) {
              console.info('[image-diversity] worker pool 사용 (백그라운드 스레드)');
            } else {
              console.warn('[image-diversity] worker pool 미사용 — 메인 thread 실행 (UI 지연 가능). new Worker 스폰 실패 추정.');
            }
            type ImageSelectionMeta = import('./types').ImageSelectionMeta;
            type AutoExcludeReason = import('@/lib/megaload/services/client-folder-scanner').AutoExcludeReason;
            // 상세이미지 자동 제외 사유 맵: 상품 idx → (이미지 origIdx → reason)
            const detailAutoExcludeMaps: Map<number, Map<number, AutoExcludeReason>> = new Map();

            const latestForFilter = productsRef.current;
            const detailOrderMap: Map<number, number[]> = new Map();
            const reviewOrderMap: Map<number, number[]> = new Map();
            const detailMetaMap: Map<number, ImageSelectionMeta> = new Map();
            const reviewMetaMap: Map<number, ImageSelectionMeta> = new Map();

            // 상품별 이미지 분석 — 병렬 워커 풀
            // Option C 속도패치:
            //   - PRODUCT_PARALLEL을 하드웨어 코어 수 기반 dynamic (8→최대 16)
            //   - ensureObjectUrl 호출을 Promise.all로 병렬화 (이전 sequential await → 30장 100~300ms 절약)
            //   - 리뷰이미지 relevance scoring 스킵 (trustFolder=true, UI 표시용일 뿐 필터링 미사용)
            const PRODUCT_PARALLEL = typeof navigator !== 'undefined'
              ? Math.min(16, Math.max(8, navigator.hardwareConcurrency || 8))
              : 8;

            // ─── 분석 후보 상한 (속도패치) ──────────────────────────────────
            //   상세페이지는 20~50장씩 들어오지만 최종 선택은 detail 10 / review 5 장뿐.
            //   후보가 상한을 넘으면 "위치기반 균등 샘플링"으로 추려서 디코드·O(N²) 쌍비교를
            //   후보 수에 비례해 줄인다. 순서(첫·끝 포함)를 보존해 상세페이지 서사 커버리지 유지.
            //   ★ 속도패치3: 상한 16/10 → 12/6 으로 추가 하향. 다양성 분석의 병목은 후보 이미지를
            //   디스크에서 읽고 디코드하는 I/O 이므로, 후보 장수가 곧 속도. 원본(30/16) 대비
            //   상세 60%↓·리뷰 62%↓ 로 읽기·디코드 대폭 감소. 상세는 최종 10장 선택 자리에서
            //   후보 12장이라 ad/dup 자동제외는 유지하되 헤비 상품(30~50장)의 I/O 를 크게 절감.
            //   리뷰는 UI 표시 순서용이라 6장이면 충분.
            const CANDIDATE_CAP_DETAIL = 12; // detail maxCount=10 → 후보 12
            const CANDIDATE_CAP_REVIEW = 6;  // review maxCount=5 → 후보 6
            const sampleEvenly = <T,>(arr: T[], cap: number): T[] => {
              if (arr.length <= cap) return arr;
              const step = (arr.length - 1) / (cap - 1);
              const seen = new Set<number>();
              const out: T[] = [];
              for (let i = 0; i < cap; i++) {
                const idx = Math.round(i * step);
                if (!seen.has(idx)) { seen.add(idx); out.push(arr[idx]); }
              }
              return out;
            };

            let nextIdx = 0;
            const processProduct = async (idx: number): Promise<void> => {
              const p = latestForFilter[idx];

              // 메인이미지 URLs (이상치 비교 기준)
              const mainUrls = (p.scannedMainImages ?? [])
                .map(img => img.objectUrl)
                .filter((u): u is string => !!u)
                .slice(0, 3);

              // ─── 상세이미지 다양성 선택 ───────────────────────
              const detailImgs = p.scannedDetailImages ?? [];
              const detailTask = (async () => {
                if (detailImgs.length === 0) return;
                // Option C: 순차 await → Promise.all 병렬화 (30장 기준 100~300ms 절약)
                const detailUrls: (string | null)[] = await Promise.all(
                  detailImgs.map(async img => (await ensureObjectUrl(img)) ?? null),
                );
                const rawDetailMap: { origIdx: number; url: string }[] = [];
                for (let j = 0; j < detailUrls.length; j++) {
                  if (detailUrls[j]) rawDetailMap.push({ origIdx: j, url: detailUrls[j]! });
                }
                if (rawDetailMap.length === 0) return;
                // 후보 상한 — 30장 초과 시 균등 샘플링 (origIdx 보존, 다운스트림 매핑 일관)
                const validDetailMap = sampleEvenly(rawDetailMap, CANDIDATE_CAP_DETAIL);

                const urls = validDetailMap.map(e => e.url);
                try {
                  // 3개 분석을 병렬 실행 — 픽셀캐시 공유로 디코드 1회만 일어남
                  const [result, adFilter, dup] = await Promise.all([
                    selectDiverseImages(
                      urls,
                      // trustFolderContents: review_images 폴더에서 승격된 사용자 큐레이션 이미지는
                      //   품질필터(어두운 배경/고채도/배너)를 건너뛴다 (리뷰 사진 특성상 과도 필터링됨)
                      { maxCount: 10, referenceUrls: mainUrls, trustFolderContents: true },
                    ),
                    // 광고/텍스트/빈 이미지 검출 (trustFolder와 무관하게 강제 실행)
                    filterDetailPageImages(urls).catch(() => [] as Awaited<ReturnType<typeof filterDetailPageImages>>),
                    // 중복 검출 — 색상 히스토그램 코사인 0.95+
                    detectDuplicateImages(urls, 0.95).catch(() => ({ keptIndices: [], duplicateIndices: [] as number[], clusterMap: new Map<number, number>() })),
                  ]);

                  // selectedIndices는 validDetailMap 내의 인덱스 → origIdx로 변환
                  const selectedOrigIndices = result.selectedIndices.map(i => validDetailMap[i].origIdx);

                  // ─── 자동 제외 검출 (광고/텍스트 + 중복) ───
                  const detailReasonMap = new Map<number, AutoExcludeReason>();
                  for (const r of adFilter) {
                    if (r.filtered) {
                      const origIdx = validDetailMap[r.index].origIdx;
                      // text_banner / dark_background / colored_banner / promotional_image → text_banner
                      // empty_image → empty_image
                      const reason: AutoExcludeReason =
                        r.reason === 'empty_image' ? 'empty_image' : 'text_banner';
                      detailReasonMap.set(origIdx, reason);
                    }
                  }
                  for (const dupIdx of dup.duplicateIndices) {
                    const origIdx = validDetailMap[dupIdx].origIdx;
                    // 텍스트 배너로 이미 태깅된 이미지는 그대로 두기
                    if (!detailReasonMap.has(origIdx)) {
                      detailReasonMap.set(origIdx, 'duplicate');
                    }
                  }

                  // ─── 안전장치: MIN_KEEP 보호 (상세이미지) ───
                  // 자동 제외 후 selectedOrigIndices에 5장 미만 남으면 원본순으로 보충
                  const DETAIL_MIN_KEEP = 5;
                  const minKeep = Math.min(DETAIL_MIN_KEEP, selectedOrigIndices.length);
                  let filteredSelected = selectedOrigIndices.filter(i => !detailReasonMap.has(i));

                  if (filteredSelected.length < minKeep && detailReasonMap.size > 0) {
                    // 우선순위: duplicate < text_banner < empty_image (중복부터 풀어주기)
                    const reasonPriority: Record<AutoExcludeReason, number> = {
                      duplicate: 1,
                      text_banner: 2,
                      empty_image: 3,
                      hard_filter: 2,
                      low_score: 1,
                      color_outlier: 2,
                      unrelated_to_main: 3,
                    };
                    const taggedSorted = selectedOrigIndices
                      .filter(i => detailReasonMap.has(i))
                      .sort((a, b) => (reasonPriority[detailReasonMap.get(a)!] ?? 99) - (reasonPriority[detailReasonMap.get(b)!] ?? 99));
                    let releaseCount = minKeep - filteredSelected.length;
                    for (const origIdx of taggedSorted) {
                      if (releaseCount <= 0) break;
                      detailReasonMap.delete(origIdx);
                      releaseCount--;
                    }
                    filteredSelected = selectedOrigIndices.filter(i => !detailReasonMap.has(i));
                    console.warn(`[detail-auto-exclude] ${p.productCode}: MIN_KEEP=${minKeep} 보호 — ${minKeep - (selectedOrigIndices.length - taggedSorted.length)}장 자동제외에서 해제`);
                  }

                  if (detailReasonMap.size > 0) {
                    const summary = Array.from(detailReasonMap.entries())
                      .map(([i, r]) => `#${i}=${r}`)
                      .slice(0, 8)
                      .join(', ');
                    console.info(`[detail-auto-exclude] ${p.productCode}: ${detailReasonMap.size}장 자동 제외 — ${summary}${detailReasonMap.size > 8 ? '...' : ''}`);
                    detailAutoExcludeMaps.set(idx, detailReasonMap);
                  }

                  // 전부 필터 탈락 시 order를 설정하지 않음 (undefined = 전체 선택)
                  if (filteredSelected.length > 0) {
                    detailOrderMap.set(idx, filteredSelected);
                  } else if (selectedOrigIndices.length > 0) {
                    // 자동 제외 후 0장 → 일단 selectedOrigIndices 그대로 사용 (안전장치)
                    detailOrderMap.set(idx, selectedOrigIndices);
                  }
                  detailMetaMap.set(idx, {
                    diversityScore: result.diversityScore,
                    imageTypes: result.imageTypes,
                    clusterCount: result.clusterCount,
                    watermarkScores: result.watermarkScores,
                    relevanceScores: result.relevanceScores?.map(r => ({
                      index: validDetailMap[r.index]?.origIdx ?? r.index,
                      score: r.score,
                    })),
                  });
                } catch (e) {
                  console.warn(`[detail-diversity] ${p.productCode}: 다양성 선택 실패`, e);
                }
              })();

              // ─── 리뷰이미지 다양성 선택 ───────────────────────
              const reviewImgs = p.scannedReviewImages ?? [];
              const reviewTask = (async () => {
                if (reviewImgs.length === 0) return;
                // Option C: 순차 await → Promise.all 병렬화
                const reviewUrls: (string | null)[] = await Promise.all(
                  reviewImgs.map(async img => (await ensureObjectUrl(img)) ?? null),
                );
                const rawReviewMap: { origIdx: number; url: string }[] = [];
                for (let j = 0; j < reviewUrls.length; j++) {
                  if (reviewUrls[j]) rawReviewMap.push({ origIdx: j, url: reviewUrls[j]! });
                }
                if (rawReviewMap.length === 0) return;
                const validReviewMap = sampleEvenly(rawReviewMap, CANDIDATE_CAP_REVIEW);

                try {
                  // Option C: referenceUrls 제거 — trustFolder=true이므로 cross-reference outlier는 이미 스킵.
                  // 잔존하던 scoreProductRelevance(Step 2.5)도 UI 표시용일 뿐 필터링 미사용 → 안전하게 제거.
                  const result = await selectDiverseImages(
                    validReviewMap.map(e => e.url),
                    { maxCount: 5, trustFolderContents: true },
                  );
                  const selectedOrigIndices = result.selectedIndices.map(i => validReviewMap[i].origIdx);
                  if (selectedOrigIndices.length > 0) {
                    reviewOrderMap.set(idx, selectedOrigIndices);
                  }
                  reviewMetaMap.set(idx, {
                    diversityScore: result.diversityScore,
                    imageTypes: result.imageTypes,
                    clusterCount: result.clusterCount,
                    watermarkScores: result.watermarkScores,
                    relevanceScores: result.relevanceScores?.map(r => ({
                      index: validReviewMap[r.index]?.origIdx ?? r.index,
                      score: r.score,
                    })),
                  });
                } catch (e) {
                  console.warn(`[review-diversity] ${p.productCode}: 다양성 선택 실패`, e);
                }
              })();

              // 상세 + 리뷰 병렬 실행 (서로 독립 — 픽셀캐시 공유로 race-free)
              await Promise.all([detailTask, reviewTask]);

              // 5개마다 yield (워커별로 yield)
              if ((idx + 1) % 5 === 0) await new Promise(r => setTimeout(r, 0));
            };

            // 워커풀 path: 상품 분석을 Web Worker에 dispatch (CPU 작업을 워커 thread로)
            const processProductInWorkerThread = async (idx: number): Promise<void> => {
              const p = latestForFilter[idx];
              const detailImgs = p.scannedDetailImages ?? [];
              const reviewImgs = p.scannedReviewImages ?? [];
              const mainImgs = p.scannedMainImages ?? [];

              // 1. handle → File 변환 (병렬)
              const [detailFileResults, reviewFileResults, mainFileResults] = await Promise.all([
                Promise.all(detailImgs.map(img => img.handle.getFile().catch(() => null))),
                Promise.all(reviewImgs.map(img => img.handle.getFile().catch(() => null))),
                Promise.all(mainImgs.slice(0, 3).map(img => img.handle.getFile().catch(() => null))),
              ]);

              const rawDetailFiles: { origIdx: number; file: File }[] = [];
              detailFileResults.forEach((f, j) => { if (f) rawDetailFiles.push({ origIdx: j, file: f }); });
              const rawReviewFiles: { origIdx: number; file: File }[] = [];
              reviewFileResults.forEach((f, j) => { if (f) rawReviewFiles.push({ origIdx: j, file: f }); });
              // 후보 상한 — 균등 샘플링 (origIdx 보존). 워커로 넘기는 파일 수 자체를 줄여 디코드·O(N²) 절감
              const detailFilesWithIdx = sampleEvenly(rawDetailFiles, CANDIDATE_CAP_DETAIL);
              const reviewFilesWithIdx = sampleEvenly(rawReviewFiles, CANDIDATE_CAP_REVIEW);
              const mainFiles: File[] = mainFileResults.filter((f): f is File => !!f);

              if (detailFilesWithIdx.length === 0 && reviewFilesWithIdx.length === 0) return;

              // 2. 워커풀에 분석 위임
              let result;
              try {
                result = await imageAnalysisPool.analyzeProduct({
                  detailFiles: detailFilesWithIdx.map(e => e.file),
                  reviewFiles: reviewFilesWithIdx.map(e => e.file),
                  mainFiles,
                  detailMaxCount: 10,
                  reviewMaxCount: 5,
                });
              } catch (e) {
                console.warn(`[image-diversity-worker] 상품 ${idx} 실패 — 메인 thread fallback`, e);
                return processProduct(idx);
              }

              // 3. detail 결과 적용 (메인 thread path와 동일 후처리)
              if (result.detail && detailFilesWithIdx.length > 0) {
                const { diverse, adFilter, dup } = result.detail;
                const selectedOrigIndices = diverse.selectedIndices.map(i => detailFilesWithIdx[i]?.origIdx ?? i);

                const detailReasonMap = new Map<number, AutoExcludeReason>();
                for (const r of adFilter) {
                  if (r.filtered) {
                    const origIdx = detailFilesWithIdx[r.index]?.origIdx;
                    if (origIdx === undefined) continue;
                    const reason: AutoExcludeReason = r.reason === 'empty_image' ? 'empty_image' : 'text_banner';
                    detailReasonMap.set(origIdx, reason);
                  }
                }
                for (const dupIdx of dup.duplicateIndices) {
                  const origIdx = detailFilesWithIdx[dupIdx]?.origIdx;
                  if (origIdx === undefined) continue;
                  if (!detailReasonMap.has(origIdx)) detailReasonMap.set(origIdx, 'duplicate');
                }

                const DETAIL_MIN_KEEP = 5;
                const minKeep = Math.min(DETAIL_MIN_KEEP, selectedOrigIndices.length);
                let filteredSelected = selectedOrigIndices.filter(i => !detailReasonMap.has(i));
                if (filteredSelected.length < minKeep && detailReasonMap.size > 0) {
                  const reasonPriority: Record<AutoExcludeReason, number> = {
                    duplicate: 1, text_banner: 2, empty_image: 3,
                    hard_filter: 2, low_score: 1, color_outlier: 2, unrelated_to_main: 3,
                  };
                  const taggedSorted = selectedOrigIndices
                    .filter(i => detailReasonMap.has(i))
                    .sort((a, b) => (reasonPriority[detailReasonMap.get(a)!] ?? 99) - (reasonPriority[detailReasonMap.get(b)!] ?? 99));
                  let releaseCount = minKeep - filteredSelected.length;
                  for (const origIdx of taggedSorted) {
                    if (releaseCount <= 0) break;
                    detailReasonMap.delete(origIdx);
                    releaseCount--;
                  }
                  filteredSelected = selectedOrigIndices.filter(i => !detailReasonMap.has(i));
                }

                if (detailReasonMap.size > 0) detailAutoExcludeMaps.set(idx, detailReasonMap);
                if (filteredSelected.length > 0) {
                  detailOrderMap.set(idx, filteredSelected);
                } else if (selectedOrigIndices.length > 0) {
                  detailOrderMap.set(idx, selectedOrigIndices);
                }
                detailMetaMap.set(idx, {
                  diversityScore: diverse.diversityScore,
                  imageTypes: diverse.imageTypes,
                  clusterCount: diverse.clusterCount,
                  watermarkScores: diverse.watermarkScores,
                  relevanceScores: diverse.relevanceScores?.map(r => ({
                    index: detailFilesWithIdx[r.index]?.origIdx ?? r.index,
                    score: r.score,
                  })),
                });
              }

              // 4. review 결과 적용
              if (result.review && reviewFilesWithIdx.length > 0) {
                const selectedOrigIndices = result.review.selectedIndices.map(i => reviewFilesWithIdx[i]?.origIdx ?? i);
                if (selectedOrigIndices.length > 0) reviewOrderMap.set(idx, selectedOrigIndices);
                reviewMetaMap.set(idx, {
                  diversityScore: result.review.diversityScore,
                  imageTypes: result.review.imageTypes,
                  clusterCount: result.review.clusterCount,
                  watermarkScores: result.review.watermarkScores,
                });
              }
            };

            // 워커 풀 실행
            const productWorker = async () => {
              while (true) {
                const idx = nextIdx++;
                if (idx >= latestForFilter.length) return;
                try {
                  if (useWorkerPool) await processProductInWorkerThread(idx);
                  else await processProduct(idx);
                }
                catch (e) { console.warn(`[image-diversity] 상품 ${idx} 처리 실패`, e); }
              }
            };
            await Promise.all(
              Array.from({ length: Math.min(PRODUCT_PARALLEL, latestForFilter.length) }, () => productWorker()),
            );

            // 결과 적용 — ★ 사용자가 이미 선택한 경우(editedDetailImageOrder 정의됨) 덮어쓰지 않음
            if (detailOrderMap.size > 0 || reviewOrderMap.size > 0 || detailAutoExcludeMaps.size > 0) {
              setProducts(prev => prev.map((p, i) => {
                const detailOrder = detailOrderMap.get(i);
                const reviewOrder = reviewOrderMap.get(i);
                const detailMeta = detailMetaMap.get(i);
                const reviewMeta = reviewMetaMap.get(i);
                const detailReasonMap = detailAutoExcludeMaps.get(i);
                if (!detailOrder && !reviewOrder && !detailReasonMap) return p;

                // 사용자 수동 선택 보존
                const shouldSetDetail = detailOrder && p.editedDetailImageOrder === undefined;
                const shouldSetReview = reviewOrder && p.editedReviewImageOrder === undefined;

                // scannedDetailImages에 자동 제외 사유 태깅
                // ★ 수동 제외(autoExcludeDetail==='manual')는 보존
                let taggedDetailImages = p.scannedDetailImages;
                if (detailReasonMap && p.scannedDetailImages) {
                  taggedDetailImages = p.scannedDetailImages.map((img, j) => {
                    if (img.autoExcludeDetail === 'manual') return img;
                    const reason = detailReasonMap.get(j);
                    if (reason) return { ...img, autoExcludeReason: reason };
                    if (img.autoExcludeReason) {
                      const { autoExcludeReason: _r, autoExcludeDetail: _d, ...rest } = img;
                      return rest;
                    }
                    return img;
                  });
                }

                return {
                  ...p,
                  ...(shouldSetDetail ? { editedDetailImageOrder: detailOrder } : {}),
                  ...(shouldSetReview ? { editedReviewImageOrder: reviewOrder } : {}),
                  // 메타(분석 정보)는 덮어써도 무해 — UI 점수 표시용
                  ...(detailMeta ? { detailImageSelectionMeta: detailMeta } : {}),
                  ...(reviewMeta ? { reviewImageSelectionMeta: reviewMeta } : {}),
                  ...(taggedDetailImages !== p.scannedDetailImages ? { scannedDetailImages: taggedDetailImages } : {}),
                };
              }));
              console.info(`[image-diversity] 상세이미지 ${detailOrderMap.size}건, 리뷰이미지 ${reviewOrderMap.size}건 다양성 기반 자동 선택 완료, 자동제외 ${detailAutoExcludeMaps.size}건 태그 (사용자 수동 선택은 보존)`);
            }
          }
        }

        } catch (e) {
          console.error('[auto-pipeline] Step 3/3.7 (이미지 분석) 실패:', e);
          // UI 응답성 보장 — 진행 상태바를 강제로 'complete'로 갱신
          setImageFilterProgress(prev => ({
            done: prev.total || latest.length,
            total: prev.total || latest.length,
            phase: 'complete',
          }));
        }

        // Step 4. 스톡 이미지 fetch
        try {
          await runStockImageFetch(productsRef.current);
        } catch (e) {
          console.error('[auto-pipeline] Step 4 (스톡 이미지) 실패:', e);
        }

        console.info('[auto-pipeline] 종료');
      })();
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoMatchingProgress, autoMatchStats, pipelineRan, step]);

  // ---- Browse folder (showDirectoryPicker) ----
  const handleBrowseFolder = useCallback(async () => {
    setBrowsingFolder(true);
    setBrowseProgress(null);
    setScanError('');
    try {
      const { dirName, products: scanned, thirdPartyImages: tpImages } = await pickAndScanFolder((p) => {
        setBrowseProgress({ current: p.current, total: p.total, currentName: p.currentName, phase: p.phase });
      });
      if (scanned.length === 0) {
        setScanError(`"${dirName}" 폴더에 product_* 하위 폴더가 없습니다.`);
        setBrowsingFolder(false);
        return;
      }

      // 제3자 이미지 저장 (배치 폴더의 '제3자이미지/' 하위 폴더)
      if (tpImages.length > 0) {
        setThirdPartyImages(tpImages);
        console.info(`[browse] 제3자 이미지 ${tpImages.length}장 로드`);
      }

      const editableProducts: EditableProduct[] = scanned.map((sp) => {
        const sourcePrice = sp.productJson.price || 0;
        // 초저가 의심 케이스: 크롤러가 단위가격(ml/g당)을 저장한 경우 방어
        if (sourcePrice > 0 && sourcePrice < 1000) {
          console.warn(`[browse] ⚠️ sourcePrice 비정상 저가 ${sourcePrice}원 | ${sp.productCode} — product.json 의 price 필드 재확인 필요`);
        }
        const rawName = sp.productJson.name || sp.productJson.title || '';
        const rawBrand = sp.productJson.brand || '';
        const resolvedBrand = isValidBrand(rawBrand) ? rawBrand : extractBrandFromName(rawName);
        return {
          productCode: sp.productCode,
          sourceUrl: sp.sourceUrl,
          name: rawName || `product_${sp.productCode}`,
          // ★ 검증 통과한 brand만 저장 (UI 문구/오염 데이터 제거) — 상품명 생성 파이프라인 오염 방지
          brand: resolvedBrand,
          tags: sp.productJson.tags || [],
          description: sp.productJson.description || '',
          // 원본 인증(KC 등) 보존 — 등록 시 sourceCertifications 로 전달돼 서버가 카테고리 grounding(올인원과 동일)
          certifications: Array.isArray(sp.productJson.certifications) ? sp.productJson.certifications : undefined,
          sourcePrice,
          sellingPrice: sourcePrice,
          mainImageCount: sp.mainImages.length,
          detailImageCount: sp.detailImages.length,
          infoImageCount: sp.infoImages.length,
          reviewImageCount: sp.reviewImages.length,
          mainImages: [],
          detailImages: [],
          infoImages: [],
          reviewImages: [],
          folderPath: `browser://${dirName}/${sp.folderName}`,
          hasProductJson: !!(sp.productJson.name || sp.productJson.title),
          naverCategoryId: (sp.productJson.naverCategoryId as string)
            || (sp.productJson.sourceCategory as { categoryId?: string })?.categoryId
            || undefined,
          uid: `browser://${dirName}/${sp.folderName}::${sp.productCode}`,
          editedName: `${resolvedBrand} ${sp.productCode}`,
          editedBrand: resolvedBrand.slice(0, 2),
          editedSellingPrice: sourcePrice,
          // 정가 = 판매가 × 1.5 (쿠팡 할인태그 33% 표시용, 100원 단위 올림)
          editedOriginalPrice: Math.ceil((sourcePrice * 1.5) / 100) * 100,
          editedDisplayProductName: '', // 비워두면 runTitleGeneration에서 SEO 최적화 상품명 자동 생성
          editedCategoryCode: '',
          editedCategoryName: '',
          categoryConfidence: 0,
          categorySource: '',
          selected: true,
          // ★ review 폴더 이미지를 대표이미지 후보로 자동 promote (최대 10장).
          //   기존: review 는 별도 보관, 사용자가 수동 토글로만 main 등록.
          //   사용자 요청: review 폴더 사진도 대표이미지에 자동 노출되어야 함
          //   (꽃샷/실물샷 등 좋은 이미지가 review에 자주 있음).
          //   스코어링이 이후 자동 정렬 + 부적합한 review 사진은 자동제외 처리.
          scannedMainImages: [
            ...sp.mainImages,
            ...(sp.reviewImages || []).slice(0, 10).map((img, idx) => ({
              ...img,
              promotedFromReview: idx,
            })),
          ],
          scannedDetailImages: sp.detailImages,
          scannedInfoImages: sp.infoImages,
          scannedReviewImages: sp.reviewImages,
          productDirHandle: sp.dirHandle,
          status: 'pending' as const,
        };
      });

      const withPricing = editableProducts.map((p) => {
        const bracket = brackets.find((b) => p.sourcePrice >= b.minPrice && p.sourcePrice < (b.maxPrice ?? Infinity));
        const rate = bracket ? bracket.marginRate : 25;
        const sellingPrice = Math.ceil((p.sourcePrice * (1 + rate / 100)) / 100) * 100;
        const originalPrice = Math.ceil((sellingPrice * 1.5) / 100) * 100;
        return { ...p, sellingPrice, editedSellingPrice: sellingPrice, editedOriginalPrice: originalPrice };
      });

      setProducts(withPricing);
      const browserPath = `browser://${dirName}`;
      setFolderPaths((prev) => prev.includes(browserPath) ? prev : [...prev, browserPath]);
      setStep(2);
      runAutoCategory(withPricing);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') { /* user cancel */ }
      else { setScanError(err instanceof Error ? err.message : '폴더 스캔 실패'); }
    } finally {
      setBrowsingFolder(false);
      setBrowseProgress(null);
    }
  }, [brackets, runAutoCategory]);

  // ---- Auto-mode: 이미 스캔된 결과를 주입해서 step 2 로 자동 진입 ----
  // useAutoMode 가 pickAndScanFolder 를 이미 호출했기 때문에 picker 를 두 번 띄우지 않으려고 분리.
  // handleBrowseFolder 의 변환 로직과 동일 (코드 중복 있으나 격리된 진입점 유지 우선).
  const startFromScannedResult = useCallback((scan: Awaited<ReturnType<typeof pickAndScanFolder>>) => {
    const { dirName, products: scanned, thirdPartyImages: tpImages } = scan;
    if (scanned.length === 0) {
      setScanError(`"${dirName}" 폴더에 product_* 하위 폴더가 없습니다.`);
      return;
    }
    setRestoreCandidate(null);
    restoreDataRef.current = null;
    if (tpImages.length > 0) setThirdPartyImages(tpImages);

    const editableProducts: EditableProduct[] = scanned.map((sp) => {
      const sourcePrice = sp.productJson.price || 0;
      const rawName = sp.productJson.name || sp.productJson.title || '';
      const rawBrand = sp.productJson.brand || '';
      const resolvedBrand = isValidBrand(rawBrand) ? rawBrand : extractBrandFromName(rawName);
      return {
        catalogSource: sp.productJson.catalogSource,
        productCode: sp.productCode,
        sourceUrl: sp.sourceUrl,
        name: rawName || `product_${sp.productCode}`,
        brand: resolvedBrand,
        tags: sp.productJson.tags || [],
        description: sp.productJson.description || '',
        // 원본 인증(KC 등) 보존 — 등록 시 sourceCertifications 로 전달돼 서버가 카테고리 grounding(올인원과 동일)
        certifications: Array.isArray(sp.productJson.certifications) ? sp.productJson.certifications : undefined,
        sourcePrice,
        sellingPrice: sourcePrice,
        mainImageCount: sp.mainImages.length,
        detailImageCount: sp.detailImages.length,
        infoImageCount: sp.infoImages.length,
        reviewImageCount: sp.reviewImages.length,
        mainImages: [],
        detailImages: [],
        infoImages: [],
        reviewImages: [],
        folderPath: `browser://${dirName}/${sp.folderName}`,
        hasProductJson: !!(sp.productJson.name || sp.productJson.title),
        naverCategoryId: (sp.productJson.naverCategoryId as string)
          || (sp.productJson.sourceCategory as { categoryId?: string })?.categoryId
          || undefined,
        uid: `browser://${dirName}/${sp.folderName}::${sp.productCode}`,
        editedName: `${resolvedBrand} ${sp.productCode}`,
        editedBrand: resolvedBrand.slice(0, 2),
        editedSellingPrice: sourcePrice,
        editedOriginalPrice: Math.ceil((sourcePrice * 1.5) / 100) * 100,
        editedDisplayProductName: '',
        editedCategoryCode: '',
        editedCategoryName: '',
        categoryConfidence: 0,
        categorySource: '',
        selected: true,
        scannedMainImages: [
          ...sp.mainImages,
          ...(sp.reviewImages || []).slice(0, 10).map((img, idx) => ({ ...img, promotedFromReview: idx })),
        ],
        scannedDetailImages: sp.detailImages,
        scannedInfoImages: sp.infoImages,
        scannedReviewImages: sp.reviewImages,
        productDirHandle: sp.dirHandle,
        status: 'pending' as const,
      };
    });

    const withPricing = editableProducts.map((p) => {
      const bracket = brackets.find((b) => p.sourcePrice >= b.minPrice && p.sourcePrice < (b.maxPrice ?? Infinity));
      const rate = bracket ? bracket.marginRate : 25;
      const sellingPrice = Math.ceil((p.sourcePrice * (1 + rate / 100)) / 100) * 100;
      const originalPrice = Math.ceil((sellingPrice * 1.5) / 100) * 100;
      return { ...p, sellingPrice, editedSellingPrice: sellingPrice, editedOriginalPrice: originalPrice };
    });

    setProducts(withPricing);
    const browserPath = `browser://${dirName}`;
    setFolderPaths((prev) => prev.includes(browserPath) ? prev : [...prev, browserPath]);
    setStep(2);
    runAutoCategory(withPricing);
  }, [brackets, runAutoCategory]);

  // ---- #16 Session recovery: 자동저장 (2초 debounce, Step 2에서만) ----
  const SESSION_KEY = 'megaload_bulk_session';
  const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7일 (IndexedDB 영속 — 브라우저 닫혀도/크래시나도 유지)
  /** 스캐너 로직 변경 시 bump → 이전 세션 무효화 (detailImageCount 등 scan-time 필드가 달라질 때) */
  const SCANNER_VERSION = 4;
  const [sessionRestoreOffered, setSessionRestoreOffered] = useState(false);
  const [restoreCandidate, setRestoreCandidate] = useState<{ count: number; savedAt: number } | null>(null);
  const restoreDataRef = useRef<Record<string, unknown> | null>(null);
  // 자동저장 상태(UI 배지용) — 사용자가 "저장되고 있다"를 눈으로 확인
  const [draftSaveState, setDraftSaveState] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [draftSavedAt, setDraftSavedAt] = useState<number | null>(null);

  // 변경값 전부를 IndexedDB에 저장 (서버·비용 0). 디바운스 + 탭 이탈 시 즉시 flush 로 유실 최소화.
  const saveDraftNow = useCallback(() => {
    if (step < 2 || products.length === 0) return;
    try {
      const sessionData = {
        savedAt: Date.now(),
        scannerVersion: SCANNER_VERSION,
        step, brackets, selectedOutbound, selectedReturn, deliveryChargeType,
        deliveryCharge, freeShipOverAmount, returnCharge, contactNumber,
        generateAiContent, includeReviewImages, useStockImages, preventionConfig,
        // file handle은 직렬화 불가 → strip하되 autoExcludeReason(수동제외 flag)은 별도 맵 보관(복원 시 재적용)
        products: products.map((p) => {
          const { scannedMainImages, scannedDetailImages, scannedInfoImages, scannedReviewImages, ...rest } = p;
          const mainExcludeMap: Record<number, string> = {};
          scannedMainImages?.forEach((img, idx) => { if (img.autoExcludeReason) mainExcludeMap[idx] = img.autoExcludeReason; });
          return {
            ...rest, _persistedMainExcludeMap: mainExcludeMap,
            ...(p.catalogSource ? { _catalogImages: {
              main: scannedMainImages, detail: scannedDetailImages, info: scannedInfoImages, review: scannedReviewImages,
            } } : {}),
          };
        }),
        imagePreuploadCache: imagePreuploadCacheRef.current, // CDN URL은 직렬화 가능 → 복원 시 이미지 유지
      };
      setDraftSaveState('saving');
      void saveDraft(SESSION_KEY, JSON.stringify(sessionData))
        .then(() => { setDraftSaveState('saved'); setDraftSavedAt(Date.now()); })
        .catch(() => { setDraftSaveState('idle'); });
      try {
        localStorage.setItem('megaload_user_prefs', JSON.stringify({
          brackets, selectedOutbound, selectedReturn, deliveryChargeType,
          deliveryCharge, freeShipOverAmount, returnCharge, contactNumber,
          generateAiContent, includeReviewImages, useStockImages, preventionConfig,
        }));
      } catch { /* localStorage 불가 */ }
    } catch { /* 직렬화/저장 실패 무시 */ }
  }, [step, products, brackets, selectedOutbound, selectedReturn, deliveryChargeType, deliveryCharge, freeShipOverAmount, returnCharge, contactNumber, generateAiContent, includeReviewImages, useStockImages, preventionConfig]);

  // 변경 0.8초 후 자동저장 (이전 2초 → 단축, 크래시 유실구간 최소화)
  useEffect(() => {
    const timer = setTimeout(saveDraftNow, 800);
    return () => clearTimeout(timer);
  }, [saveDraftNow]);

  // 탭 닫기/새로고침/백그라운드 전환 "순간" 즉시 저장 — 디바운스 대기분도 절대 안 날아가게
  useEffect(() => {
    const onHide = () => { if (document.visibilityState === 'hidden') saveDraftNow(); };
    window.addEventListener('pagehide', saveDraftNow);
    document.addEventListener('visibilitychange', onHide);
    return () => {
      window.removeEventListener('pagehide', saveDraftNow);
      document.removeEventListener('visibilitychange', onHide);
    };
  }, [saveDraftNow]);

  // 마운트 시 사용자 설정 영구 복원 (sessionStorage 만료와 무관)
  useEffect(() => {
    try {
      const raw = localStorage.getItem('megaload_user_prefs');
      if (!raw) return;
      const prefs = JSON.parse(raw);
      // 명시적으로 저장된 값만 복원 — 기본값(5000) 덮어쓰기 방지
      if (prefs.returnCharge !== undefined && prefs.returnCharge > 0) setReturnCharge(prefs.returnCharge);
      if (prefs.deliveryCharge !== undefined) setDeliveryCharge(prefs.deliveryCharge);
      if (prefs.freeShipOverAmount !== undefined) setFreeShipOverAmount(prefs.freeShipOverAmount);
      if (prefs.deliveryChargeType) setDeliveryChargeType(prefs.deliveryChargeType);
      if (prefs.contactNumber) setContactNumber(prefs.contactNumber);
      if (prefs.selectedOutbound) setSelectedOutbound(prefs.selectedOutbound);
      if (prefs.selectedReturn) setSelectedReturn(prefs.selectedReturn);
      if (prefs.generateAiContent !== undefined) setGenerateAiContent(prefs.generateAiContent);
      if (prefs.includeReviewImages !== undefined) setIncludeReviewImages(prefs.includeReviewImages);
    } catch { /* ignore */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 마운트 시 서버에 저장된 사용자 설정 로드 (계정 단위 영구 저장 — localStorage보다 우선)
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/megaload/settings/bulk-register-prefs');
        if (cancelled) return;
        if (!res.ok) { setServerPrefsLoaded(true); return; }
        const { prefs } = await res.json();
        if (!prefs || cancelled) { setServerPrefsLoaded(true); return; }
        if (prefs.returnCharge !== undefined && prefs.returnCharge > 0) setReturnCharge(prefs.returnCharge);
        if (prefs.deliveryCharge !== undefined) setDeliveryCharge(prefs.deliveryCharge);
        if (prefs.freeShipOverAmount !== undefined) setFreeShipOverAmount(prefs.freeShipOverAmount);
        if (prefs.deliveryChargeType) setDeliveryChargeType(prefs.deliveryChargeType);
        if (prefs.contactNumber) setContactNumber(prefs.contactNumber);
        if (prefs.selectedOutbound) setSelectedOutbound(prefs.selectedOutbound);
        if (prefs.selectedReturn) setSelectedReturn(prefs.selectedReturn);
        if (prefs.generateAiContent !== undefined) setGenerateAiContent(prefs.generateAiContent);
        if (prefs.includeReviewImages !== undefined) setIncludeReviewImages(prefs.includeReviewImages);
        if (prefs.useStockImages !== undefined) setUseStockImages(prefs.useStockImages);
        if (prefs.preventionConfig) setPreventionConfig(prefs.preventionConfig);
        if (Array.isArray(prefs.brackets) && prefs.brackets.length > 0) setBrackets(prefs.brackets);
        if (prefs.savedAt) setSettingsSavedAt(prefs.savedAt);
        setServerPrefsLoaded(true);
      } catch {
        if (!cancelled) setServerPrefsLoaded(true);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  // 사용자 설정 서버 저장
  const saveSettingsToServer = useCallback(async () => {
    setSavingSettings(true);
    setSettingsSaveError(null);
    try {
      const savedAt = Date.now();
      const prefs = {
        brackets,
        selectedOutbound,
        selectedReturn,
        deliveryChargeType,
        deliveryCharge,
        freeShipOverAmount,
        returnCharge,
        contactNumber,
        generateAiContent,
        includeReviewImages,
        useStockImages,
        preventionConfig,
        savedAt,
      };
      const res = await fetch('/api/megaload/settings/bulk-register-prefs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prefs }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err?.error || '저장 실패');
      }
      setSettingsSavedAt(savedAt);
    } catch (err) {
      setSettingsSaveError(err instanceof Error ? err.message : '저장 실패');
    } finally {
      setSavingSettings(false);
    }
  }, [
    brackets, selectedOutbound, selectedReturn, deliveryChargeType,
    deliveryCharge, freeShipOverAmount, returnCharge, contactNumber,
    generateAiContent, includeReviewImages, useStockImages, preventionConfig,
  ]);

  // 마운트 시 세션 복원 제안 (IndexedDB 비동기 로드)
  useEffect(() => {
    if (sessionRestoreOffered) return;
    let cancelled = false;
    void (async () => {
    try {
      const raw = await loadDraft<string>(SESSION_KEY);
      if (cancelled || !raw) return;
      const data = JSON.parse(raw);
      if (!data.savedAt || Date.now() - data.savedAt > SESSION_TTL_MS) {
        void clearDraft(SESSION_KEY);
        return;
      }
      // 스캐너 버전 불일치 → 세션 폐기 (scan-time 필드가 달라지므로 재스캔 필수)
      if (data.scannerVersion !== SCANNER_VERSION) {
        console.info(`[session] 스캐너 버전 변경(${data.scannerVersion ?? 'none'} → ${SCANNER_VERSION}) — 이전 세션 폐기, 재스캔 필요`);
        void clearDraft(SESSION_KEY);
        return;
      }
      if (data.products?.length > 0 && step === 1 && products.length === 0) {
        // 즉시 confirm 대신 배너로 제안 → 사용자가 "이어하기/새로 시작" 선택 (applyRestore/discardRestore)
        setSessionRestoreOffered(true);
        restoreDataRef.current = data;
        setRestoreCandidate({ count: data.products.length, savedAt: data.savedAt });
      }
    } catch { /* ignore parse errors */ }
    })();
    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 이어하기(복원 적용) — 배너 "이어하기" 클릭 시
  const applyRestore = useCallback(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const data = restoreDataRef.current as any;
    if (!data) return;
    const restoredCache = (data.imagePreuploadCache || {}) as Record<string, { mainImageUrls?: string[] }>;
    setProducts((data.products as (EditableProduct & { _persistedMainExcludeMap?: Record<number, string> })[]).map((p) => {
      const excludeMap = p._persistedMainExcludeMap;
      const cleanedP = { ...p } as EditableProduct & { _persistedMainExcludeMap?: Record<number, string> };
      delete cleanedP._persistedMainExcludeMap;
      // Catalog images remain readable after refresh; restore lazy readers without a folder picker.
      if (cleanedP.catalogSource) {
        const stored = (p as EditableProduct & { _catalogImages?: Record<string, ScannedImageFile[]> })._catalogImages;
        const restoreImages = (group: string) => (stored?.[group] || []).flatMap((img) => {
          if (!img.objectUrl?.startsWith('/api/megaload/naver-sourcing/products/image?')) return [];
          const params = new URL(img.objectUrl, window.location.origin).searchParams;
          const kind = params.get('group');
          if (kind !== 'main' && kind !== 'detail' && kind !== 'review') return [];
          return [{ ...img, handle: catalogImage(params.get('id') || '', kind, Number(params.get('index'))).handle }];
        });
        cleanedP.scannedMainImages = restoreImages('main');
        cleanedP.scannedDetailImages = restoreImages('detail');
        cleanedP.scannedInfoImages = restoreImages('info');
        cleanedP.scannedReviewImages = restoreImages('review');
        delete (cleanedP as EditableProduct & { _catalogImages?: unknown })._catalogImages;
      }
      const cachedMain = restoredCache[p.uid]?.mainImageUrls;
      if (cachedMain && cachedMain.length > 0) {
        const mockScanned = cachedMain.map((url, idx) => {
          const reason = excludeMap?.[idx];
          return {
            id: `restored-${p.uid}-${idx}`, name: `restored-${idx}`, path: '', size: 0,
            handle: null as unknown as FileSystemFileHandle, objectUrl: url,
            ...(reason ? { autoExcludeReason: reason as 'low_score', autoExcludeDetail: 'manual' } : {}),
          };
        });
        cleanedP.scannedMainImages = mockScanned as EditableProduct['scannedMainImages'];
        cleanedP.mainImageCount = mockScanned.length;
      }
      return { ...cleanedP, editedBrand: cleanedP.editedBrand ? cleanedP.editedBrand.slice(0, 2) : '' };
    }));
    setBrackets(data.brackets || brackets);
    setSelectedOutbound(data.selectedOutbound || '');
    setSelectedReturn(data.selectedReturn || '');
    setDeliveryChargeType(data.deliveryChargeType || 'FREE');
    setDeliveryCharge(data.deliveryCharge || 0);
    setFreeShipOverAmount(data.freeShipOverAmount || 0);
    setReturnCharge(data.returnCharge || 5000);
    setContactNumber(data.contactNumber || '');
    setGenerateAiContent(data.generateAiContent || false);
    setIncludeReviewImages(data.includeReviewImages ?? true);
    if (data.useStockImages) setUseStockImages(data.useStockImages);
    if (data.preventionConfig) setPreventionConfig(data.preventionConfig);
    if (data.imagePreuploadCache && Object.keys(data.imagePreuploadCache).length > 0) setImagePreuploadCache(data.imagePreuploadCache);
    setStep(2);
    setRestoreCandidate(null);
    restoreDataRef.current = null;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 새로 시작 — 배너 "새로 시작" 클릭 시 드래프트 삭제
  const discardRestore = useCallback(() => {
    void clearDraft(SESSION_KEY);
    setRestoreCandidate(null);
    restoreDataRef.current = null;
  }, []);

  // ---- Local validation auto-run ----
  useEffect(() => {
    if (products.length === 0 || step !== 2) return;
    // Skip validation while auto-matching is still running
    if (autoMatchingProgress !== null) return;
    const timer = setTimeout(() => {
      setProducts((prev) =>
        prev.map((p) => {
          const result = validateProductLocal({
            editedName: p.editedName,
            editedSellingPrice: p.editedSellingPrice,
            editedCategoryCode: p.editedCategoryCode,
            editedBrand: p.editedBrand,
            sourcePrice: p.sourcePrice,
            mainImageCount: p.scannedMainImages?.length ?? p.mainImageCount,
            scannedMainImages: p.scannedMainImages,
          });
          return { ...p, validationStatus: result.status, validationErrors: result.errors, validationWarnings: result.warnings };
        }),
      );
    }, 500);
    return () => clearTimeout(timer);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [products.map((p) => `${p.uid}:${p.editedName}:${p.editedSellingPrice}:${p.editedCategoryCode}:${p.editedBrand}:${p.mainImageCount}`).join(','), step, autoMatchingProgress]);

  // ---- 이미지 순서 필터링 헬퍼 ----
  function filterImagesByOrder<T>(images: T[], order: number[] | undefined): T[] {
    if (!order) return images;
    return order.filter(i => i >= 0 && i < images.length).map(i => images[i]);
  }

  // ---- Preflight용 플레이스홀더 URL ----
  // 이미지가 사전업로드되지 않았지만 로컬에 존재하는 경우
  // 프리플라이트 검증을 위해 플레이스홀더 URL 생성
  // (실제 등록 시에는 실제 업로드된 URL 사용)
  function buildPreflightPlaceholderUrls(p: EditableProduct) {
    const mainCount = p.scannedMainImages?.length || p.mainImages?.length || p.mainImageCount || 0;
    const detailRawLen = p.scannedDetailImages?.length ?? p.detailImages?.length ?? 0;
    const detailCount = (p.editedDetailImageOrder
      ? p.editedDetailImageOrder.filter(i => i >= 0 && i < detailRawLen).length
      : detailRawLen) || p.detailImageCount || 0;
    const reviewRawLen = p.scannedReviewImages?.length ?? p.reviewImages?.length ?? 0;
    const reviewCount = (p.editedReviewImageOrder
      ? p.editedReviewImageOrder.filter(i => i >= 0 && i < reviewRawLen).length
      : reviewRawLen) || p.reviewImageCount || 0;
    const infoCount = p.scannedInfoImages?.length || p.infoImages?.length || p.infoImageCount || 0;
    if (mainCount === 0) return undefined; // 이미지가 정말 없으면 undefined
    return {
      mainImageUrls: Array.from({ length: mainCount }, (_, i) => `preflight-placeholder://main/${p.uid}/${i}`),
      detailImageUrls: Array.from({ length: detailCount }, (_, i) => `preflight-placeholder://detail/${p.uid}/${i}`),
      reviewImageUrls: Array.from({ length: reviewCount }, (_, i) => `preflight-placeholder://review/${p.uid}/${i}`),
      infoImageUrls: Array.from({ length: infoCount }, (_, i) => `preflight-placeholder://info/${p.uid}/${i}`),
    };
  }

  // ---- Image preupload (백그라운드 비차단) ----
  // Step 2에서 백그라운드로 업로드 시작, 프리플라이트는 즉시 진행
  // 등록 시 캐시된 URL 사용, 없으면 on-the-fly 업로드
  const startImagePreupload = useCallback(async (targetProducts: EditableProduct[]) => {
    const browserProducts = targetProducts.filter(p =>
      p.folderPath.startsWith('browser://') && (
        (p.scannedMainImages?.length ?? 0) > 0 ||
        (p.scannedDetailImages?.length ?? 0) > 0 ||
        (p.scannedReviewImages?.length ?? 0) > 0
      )
    );
    const serverProducts = targetProducts.filter(p =>
      !p.folderPath.startsWith('browser://') && p.mainImages.length > 0
    );
    const total = browserProducts.length + serverProducts.length;

    if (total === 0) {
      setImagePreuploadProgress({ total: 0, done: 0, phase: 'complete' });
      return;
    }

    // 즉시 "완료" 표시 (프리플라이트 차단 방지) → 백그라운드에서 실제 업로드
    setImagePreuploadProgress({ total, done: 0, phase: 'uploading' });

    // 백그라운드 업로드 (비차단 — await 안 함, 프리플라이트는 먼저 진행)
    (async () => {
      // 브라우저 모드: main + detail + review 이미지를 flat 풀로 병렬 업로드
      // 우선순위: main > detail > review (main 1장만 있어도 product done 카운트되므로
      //          모든 product의 main을 먼저 처리해야 진행률이 빨리 올라감)
      type Kind = 'main' | 'detail' | 'review';
      const mainTasks: { uid: string; kind: Kind; img: ScannedImageFile }[] = [];
      const otherTasks: { uid: string; kind: Kind; img: ScannedImageFile }[] = [];
      const productUrlMap: Record<string, { main: Map<string, string>; detail: Map<string, string>; review: Map<string, string> }> = {};
      for (const p of browserProducts) {
        productUrlMap[p.uid] = { main: new Map(), detail: new Map(), review: new Map() };
        for (const img of p.scannedMainImages || []) mainTasks.push({ uid: p.uid, kind: 'main', img });
        for (const img of p.scannedDetailImages || []) otherTasks.push({ uid: p.uid, kind: 'detail', img });
        for (const img of p.scannedReviewImages || []) otherTasks.push({ uid: p.uid, kind: 'review', img });
      }
      // ★ 라운드로빈 인터리브: 각 product 의 첫 main 부터 → 모든 product main 1장 → 2장 → ...
      //   (이전: product A 의 main 전체 → B 의 main 전체 ... 순차 누적)
      //   인터리브하면 모든 product 의 첫 main 이 빨리 채워져 progress 가 즉시 상승함.
      const interleavedMain: { uid: string; kind: Kind; img: ScannedImageFile }[] = [];
      {
        const byProduct = new Map<string, ScannedImageFile[]>();
        for (const t of mainTasks) {
          const arr = byProduct.get(t.uid) || [];
          arr.push(t.img);
          byProduct.set(t.uid, arr);
        }
        const productList = Array.from(byProduct.entries());
        const maxLen = Math.max(0, ...productList.map(([, arr]) => arr.length));
        for (let i = 0; i < maxLen; i++) {
          for (const [uid, arr] of productList) {
            if (i < arr.length) interleavedMain.push({ uid, kind: 'main', img: arr[i] });
          }
        }
      }
      const allTasks = [...interleavedMain, ...otherTasks];

      let completed = 0;
      let taskIdx = 0;
      // CONCURRENCY: 클라 → Supabase Storage 직접 업로드 (우리 서버 무관, egress 비용은 동시성과 무관).
      //   ★ 36 재상향. 이전 "업로드 실패"의 진짜 원인은 동시성이 아니라 배포 차단(scripts 타입체크로
      //     next build 실패 → 36이 애초에 배포된 적 없음)이었음이 확인됨. 압축은 Web Worker 풀에서
      //     돌아 메인스레드 freezing 없고, 아래 적응형 rate-limit 가드가 429 시 자동 감속하므로 안전.
      //     업로드는 파이프라인 최장 구간이라 동시성↑ = 전체 속도 직접 단축.
      const CONCURRENCY = 36;

      // 적응형 rate-limit 가드: 429를 감지하면 잠깐(1.2s) 전 워커를 멈췄다 재개.
      // egress 바이트/스토리지 비용은 동시성과 무관하므로 비용 영향 없음 — 순수 속도/안정성용.
      let rateLimitPauseUntil = 0;

      // 실패 추적 (사용자 가시화 — silent fail 방지)
      const failureReasons: Record<string, number> = {};
      let sampleFailure: string | undefined;
      let failureCount = 0;

      // 진행률 throttle (200ms) — 매 task setState는 60워커×N 재렌더 폭주 위험
      let lastProgressUpdate = 0;
      const updateProgress = (force = false) => {
        const now = Date.now();
        if (!force && now - lastProgressUpdate < 200) return;
        lastProgressUpdate = now;
        const productsDone = Object.values(productUrlMap).filter(m => m.main.size > 0).length;
        setImagePreuploadProgress(prev => ({
          ...prev,
          done: productsDone,
          failureCount,
          failureReasons: { ...failureReasons },
          sampleFailure,
        }));
      };

      function categorizeError(err: unknown): string {
        // uploadSingleImage가 throw하는 ImageUploadError는 reason을 직접 보유 — 추측 불필요
        if (err instanceof ImageUploadError) return err.reason;
        const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
        if (msg.includes('quota') || msg.includes('storage')) return 'quota_exceeded';
        if (msg.includes('cors') || msg.includes('cross-origin')) return 'cors';
        if (msg.includes('network') || msg.includes('fetch') || msg.includes('aborted')) return 'network';
        if (msg.includes('permission') || msg.includes('denied') || msg.includes('not allowed')) return 'permission';
        if (msg.includes('handle') || msg.includes('notfound')) return 'file_handle_invalid';
        if (msg.includes('413') || msg.includes('too large')) return 'oversize';
        if (msg.includes('rate') || msg.includes('429')) return 'rate_limited';
        return 'unknown';
      }

      function describeFailure(name: string, err: unknown): string {
        if (err instanceof ImageUploadError) {
          const sizeKb = err.size ? ` (${Math.round(err.size / 1024)}KB)` : '';
          const hint =
            err.reason === 'oversize'
              ? '파일이 너무 큽니다 (5MB 초과). 원본 해상도를 줄이거나 jpg 압축률을 높이세요.'
              : err.reason === 'bad_extension'
              ? '지원하지 않는 확장자입니다. jpg/png/webp/gif만 가능합니다.'
              : err.reason === 'permission'
              ? '세션 만료/권한 오류. 페이지를 새로고침(F5) 후 다시 시도하세요. 계속되면 재로그인 필요.'
              : err.reason === 'rate_limited'
              ? 'Supabase rate limit. 잠시 후 다시 시도하세요.'
              : err.reason === 'network'
              ? '네트워크 일시 장애. 다시 등록하면 보통 성공합니다.'
              : err.reason === 'server_5xx'
              ? '서버 일시 오류. 다시 등록 시도해주세요.'
              : err.reason === 'server_4xx'
              ? '파일 형식/크기 거부. 파일을 확인하세요.'
              : '업로드 실패';
          return `${name}${sizeKb}: ${hint} [${err.reason}]`;
        }
        return `${name}: ${err instanceof Error ? err.message : String(err)}`;
      }

      // ─── 세션-스코프 dedup 캐시 ──────────────────────────────
      // 같은 파일(name+size+lastModified) 이 여러 상품에 등장하면 1회만 업로드.
      // 워터마크가 켜져 있으면 sellerBrand 가 다른 셀러는 다른 결과물 → seed 에 brand 도 포함.
      // dedupInflight 는 같은 키에 대해 두 worker 가 동시 진입 시 1번만 업로드되도록 보장.
      const dedupCache = new Map<string, string>();
      const dedupInflight = new Map<string, Promise<string>>();
      let dedupHits = 0;

      async function worker() {
        while (taskIdx < allTasks.length) {
          // 적응형 가드: 최근 429를 봤으면 쿨다운이 끝날 때까지 대기 후 진행
          const pauseMs = rateLimitPauseUntil - Date.now();
          if (pauseMs > 0) await new Promise(r => setTimeout(r, Math.min(pauseMs, 1200)));
          const idx = taskIdx++;
          if (idx >= allTasks.length) return;
          const task = allTasks[idx];
          try {
            if (task.kind === 'main' && !await isEligibleMainImage(task.img)) {
              console.info(`[preupload] 대표이미지 500×500 미만 또는 판독 불가 제외: ${task.img.name}`);
              completed++;
              updateProgress();
              continue;
            }
            const file = await task.img.handle.getFile();
            const brand = preventionConfig.enabled ? preventionConfig.sellerBrand : undefined;
            // dedup 키: 파일 식별자 + 워터마크 brand (brand 가 다르면 결과물도 다름)
            const dedupKey = `${file.name}|${file.size}|${file.lastModified}|${brand || ''}`;
            const cached = dedupCache.get(dedupKey);
            let url: string;
            if (cached) {
              dedupHits++;
              url = cached;
            } else {
              // 동시 진입 방지 — 다른 worker 가 같은 키 업로드 중이면 기다림
              let inflight = dedupInflight.get(dedupKey);
              if (!inflight) {
                inflight = (async () => {
                  const compressed = await compressImage(file, brand);
                  const u = await uploadSingleImage(compressed, task.img.name);
                  dedupCache.set(dedupKey, u);
                  return u;
                })();
                dedupInflight.set(dedupKey, inflight);
              }
              try {
                url = await inflight;
              } finally {
                dedupInflight.delete(dedupKey);
              }
            }
            // uploadSingleImage는 성공 시 항상 truthy url 반환, 실패 시 throw —
            // 빈 응답 케이스는 정의상 발생하지 않음 (이전 silent-fail 제거).
            productUrlMap[task.uid][task.kind].set(task.img.name, url);
          } catch (err) {
            failureCount++;
            const reason = categorizeError(err);
            failureReasons[reason] = (failureReasons[reason] || 0) + 1;
            // 429 감지 → 전 워커 1.2s 쿨다운 (Supabase가 한도를 줄 때만 자동 감속)
            if (reason === 'rate_limited') rateLimitPauseUntil = Date.now() + 1200;
            if (!sampleFailure) {
              sampleFailure = describeFailure(task.img.name, err);
              console.warn(`[preupload] 첫 실패 — ${task.uid}/${task.kind}/${task.img.name}:`, err);
            }
          }
          completed++;
          updateProgress();
        }
      }

      await Promise.all(
        Array.from({ length: Math.min(CONCURRENCY, allTasks.length) }, () => worker()),
      );
      updateProgress(true); // 완료 시 강제 마지막 업데이트
      if (dedupHits > 0) {
        console.log(`[preupload] dedup hit ${dedupHits}건 — 동일 파일 재업로드 회피 (egress/시간 절감)`);
      }

      // 캐시에 저장 — productsRef.current의 최신 scannedXxxImages 순서로 URL 조립
      // (preupload 도중 유저가 제거한 이미지는 Map 조회 결과에서 자연 누락됨)
      // ★ 빈 슬롯(업로드 실패)은 그대로 보존 — scannedMainImages와 1:1 인덱스 정렬 유지.
      //   filter(Boolean)로 시프트하면 등록 시점 autoExcludeReason 인덱스가 어긋나
      //   사용자가 의도하지 않은 이미지가 등록되는 버그 발생 (시나리오 B).
      //   빈 문자열은 등록 코드/서버에서 filter(Boolean)으로 자연 제거됨.
      const timestamped: Record<string, { mainImageUrls: string[]; detailImageUrls: string[]; reviewImageUrls: string[]; infoImageUrls: string[]; uploadedAt: number }> = {};
      for (const p of browserProducts) {
        const latest = productsRef.current.find(x => x.uid === p.uid);
        if (!latest) continue;
        const m = productUrlMap[p.uid];
        if (!m) continue;
        const mainUrls = (latest.scannedMainImages || [])
          .map(img => m.main.get(img.name) || '');
        // 모두 빈 슬롯이면 캐시 저장 의미 없음
        if (mainUrls.length === 0 || mainUrls.every(u => !u)) continue;
        // detail/review는 인덱스 위치 보존 (editedDetailImageOrder가 인덱스 기반)
        // 실패/제거된 슬롯은 빈 문자열로 남고, 소비 측 filterImagesByOrder + 이후 filter(Boolean)에서 제거됨
        const detailUrls = (latest.scannedDetailImages || [])
          .map(img => m.detail.get(img.name) || '');
        const reviewUrls = (latest.scannedReviewImages || [])
          .map(img => m.review.get(img.name) || '');
        timestamped[p.uid] = {
          mainImageUrls: mainUrls,
          detailImageUrls: detailUrls,
          reviewImageUrls: reviewUrls,
          infoImageUrls: [],
          uploadedAt: Date.now(),
        };
      }
      if (Object.keys(timestamped).length > 0) {
        setImagePreuploadCache(prev => ({ ...prev, ...timestamped }));
      }
      setImagePreuploadProgress({ total, done: total, phase: 'complete' });
    })();

    // 프리플라이트 차단 방지: 즉시 리턴 (백그라운드 업로드 계속 진행)
  }, [preventionConfig]);

  // ---- Deep validation ----
  const handleDeepValidation = useCallback(async () => {
    // 자동 파이프라인이 상품을 갱신한 뒤에도 최신 목록을 쓰도록 ref 로 읽는다
    const targetProducts = productsRef.current.filter((p) => p.selected);
    if (targetProducts.length === 0) return;
    setValidating(true);
    setValidationPhase('deep');
    startImagePreupload(targetProducts);

    try {
      // 작은 배치 + 더 많은 동시 워커 = 응답 latency 단축 + 진행률 빠른 상승
      // 100×2(=200 in-flight) → 25×8(=200 in-flight). 동시 inflight 동일하지만 첫 결과까지 4배 빠름.
      const BATCH = 25;
      const BATCH_CONCURRENCY = 8;
      // 배치 인덱스 만들기
      const batchStarts: number[] = [];
      for (let i = 0; i < targetProducts.length; i += BATCH) batchStarts.push(i);

      // 워커: 다음 배치 인덱스를 가져와 처리
      // 개별 배치 fetch에 30s 타임아웃 + try/catch — 한 배치 hang이 전체를 막지 않게
      let nextBatch = 0;
      const runBatchWorker = async () => {
        while (true) {
          const batchIdx = nextBatch++;
          if (batchIdx >= batchStarts.length) return;
          const start = batchStarts[batchIdx];
          const batch = targetProducts.slice(start, start + BATCH);
          try {
            const res = await fetch('/api/megaload/products/bulk-register/validate-batch', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              signal: AbortSignal.timeout(30_000),
              body: JSON.stringify({
                products: batch.map((p) => ({
                  uid: p.uid, editedName: p.editedName, editedBrand: p.editedBrand, editedSellingPrice: p.editedSellingPrice,
                  editedCategoryCode: p.editedCategoryCode, sourcePrice: p.sourcePrice,
                  mainImageCount: p.scannedMainImages?.length ?? p.mainImageCount, detailImageCount: p.detailImageCount,
                  infoImageCount: p.infoImageCount, reviewImageCount: p.reviewImageCount,
                })),
                contactNumber, dryRun: true,
                deliveryInfo: {
                  outboundShippingPlaceCode: selectedOutbound, returnCenterCode: selectedReturn,
                  deliveryChargeType, deliveryCharge: deliveryChargeType === 'FREE' ? 0 : deliveryCharge, returnCharge,
                },
                stock: 999,
              }),
            });
            if (res.ok) {
              const data = await res.json();
              setProducts((prev) => prev.map((p) => {
                const r = data.results[p.uid];
                if (!r) return p;
                return { ...p, validationStatus: r.status, validationErrors: r.errors, validationWarnings: r.warnings };
              }));
              const newDryRun: typeof dryRunResults = {};
              for (const [uid, r] of Object.entries(data.results) as [string, Record<string, unknown>][]) {
                if (r.payloadPreview || r.missingRequiredFields) {
                  newDryRun[uid] = {
                    payloadPreview: r.payloadPreview as typeof dryRunResults[string]['payloadPreview'],
                    missingRequiredFields: r.missingRequiredFields as string[],
                  };
                }
              }
              setDryRunResults((prev) => ({ ...prev, ...newDryRun }));
              if (data.categoryMeta) setCategoryMetaCache((prev) => mergeCategoryMeta(prev, data.categoryMeta));
            }
          } catch (err) {
            console.warn(`[validate-batch] batch ${batchIdx} 실패 — skip:`, err instanceof Error ? err.message : err);
            // 해당 배치 상품들을 'warning'으로 표시 (검증 미완료 상태)
            setProducts((prev) => prev.map((p) => {
              const inBatch = batch.some((b) => b.uid === p.uid);
              if (!inBatch) return p;
              return {
                ...p,
                validationStatus: 'warning' as const,
                validationWarnings: [
                  ...(p.validationWarnings || []),
                  { field: 'category', severity: 'warning', message: '검증 timeout — 카테고리 메타 응답 지연' },
                ],
              };
            }));
          }
        }
      };

      // 동시 워커 시작 (배치 수보다 많이 만들지 않음)
      // allSettled — 한 워커가 throw해도 나머지는 끝까지 실행
      await Promise.allSettled(
        Array.from({ length: Math.min(BATCH_CONCURRENCY, batchStarts.length) }, () => runBatchWorker()),
      );
      setValidationPhase('complete');
    } catch { /* ignore */ } finally { setValidating(false); }
  }, [products, contactNumber, selectedOutbound, selectedReturn, deliveryChargeType, deliveryCharge, returnCharge, startImagePreupload, dryRunResults]);

  // ---- 한번에 준비: 자동 파이프라인 → 전체 검증 → 이미지 사전업로드 (한 번의 클릭, 순서대로) ----
  const [prepareAllPhase, setPrepareAllPhase] = useState<'idle' | 'waiting_auto' | 'validating' | 'uploading' | 'complete' | 'error'>('idle');
  const handlePrepareAll = useCallback(async () => {
    if (productsRef.current.filter((p) => p.selected).length === 0) return;
    const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
    const LIMIT_MS = 30 * 60_000;
    const autoBusy = () => {
      const a = autoMatchingProgressRef.current;
      const f = imageFilterProgressRef.current;
      const t = titleGenProgressRef.current;
      const c = contentGenProgressRef.current;
      return (!!a && a.done < a.total) || f.phase === 'running' || (!!t && t.done < t.total) || (!!c && c.done < c.total);
    };
    // 1) 자동 파이프라인(카테고리·이미지 분석·상품명·상세)이 끝날 때까지 대기
    setPrepareAllPhase('waiting_auto');
    const t0 = Date.now();
    while (autoBusy() && Date.now() - t0 < LIMIT_MS) await sleep(500);
    await sleep(300); // 마지막 상태 갱신이 렌더에 반영되도록 한 박자
    // 2) 전체 검증 (dry-run)
    setPrepareAllPhase('validating');
    await handleDeepValidation();
    // 3) 이미지 사전업로드 완료까지 대기 (handleDeepValidation 이 백그라운드로 시작시킴)
    setPrepareAllPhase('uploading');
    const t1 = Date.now();
    while (imagePreuploadProgressRef.current.phase === 'uploading' && Date.now() - t1 < LIMIT_MS) await sleep(500);
    setPrepareAllPhase(imagePreuploadProgressRef.current.phase === 'error' ? 'error' : 'complete');
  }, [handleDeepValidation]);

  // ---- Preflight ----
  const handlePreflight = useCallback(async () => {
    const allSelected = products.filter(p => p.selected);
    // 프리플라이트는 "차단"이 아니라 "진단" 도구다. 로컬 validationStatus 가 error 라도
    // 실행해서 상품별 실제 원인(어느 필드가 왜)을 보여줘야 한다. (이전엔 status==='error' 를
    // 제외해, 전부 error 면 라우트 호출조차 못 하고 "모두 검증 오류"만 떠 원인 진단이 막혔음)
    // 카테고리 코드가 있어야 메타 빌드가 의미 있으므로 그것만 최소 요건으로 둔다.
    const selectedProds = allSelected.filter(p => p.editedCategoryCode);
    if (selectedProds.length === 0) {
      const noSelected = allSelected.length === 0;
      // ★ 카테고리 자동매칭이 끝나기 전이면 전 상품 카테고리가 비어 차단된다.
      //   "Step 1에서 확인" 문구는 오해 소지(사용자가 손댈 일 아님) → 매칭 대기 안내로.
      const matchingInProgress = autoMatchingProgress !== null;
      const reason = noSelected
        ? '선택된 상품이 없습니다.'
        : matchingInProgress
          ? `카테고리 자동매칭 진행 중입니다 (${autoMatchingProgress!.done}/${autoMatchingProgress!.total}). 완료되면 자동으로 검증·등록 준비가 됩니다 — 잠시만 기다려주세요.`
          : `선택된 ${allSelected.length}개의 카테고리가 아직 매칭되지 않았습니다. 카테고리 자동매칭이 끝난 뒤 다시 시도해주세요. (계속 비어 있으면 Step 1에서 카테고리를 확인하세요.)`;
      console.warn('[preflight] 0건 차단:', { selected: allSelected.length, noCategory: allSelected.filter(p => !p.editedCategoryCode).length, matchingInProgress });
      setPreflightPhase('error');
      setPreflightStats({ total: 0, pass: 0, fail: 0, warn: 0 });
      setPreflightResults({});
      setPreflightErrorReason(reason);
      if (typeof window !== 'undefined') console.error(`[프리플라이트 차단] ${reason}`);
      return;
    }

    setPreflightPhase('running');
    setPreflightResults({});
    setPreflightStats(null);
    setPreflightErrorReason(null);

    try {
      // Ref로 최신 캐시 읽기 — useCallback 클로저 stale 방지
      const currentCache = imagePreuploadCacheRef.current;

      const batchProducts = selectedProds.map(p => {
        const meta = categoryMetaCache[p.editedCategoryCode] || { noticeMeta: [], attributeMeta: [] };
        const cached = currentCache[p.uid];
        return {
          uid: p.uid,
          productCode: p.productCode,
          folderPath: p.folderPath,
          name: p.editedName,
          sourceName: p.name,
          brand: p.editedBrand,
          sellingPrice: p.editedSellingPrice,
          sourcePrice: p.sourcePrice,
          categoryCode: p.editedCategoryCode,
          categoryPath: p.editedCategoryName,
          mainImageCount: p.scannedMainImages?.length || p.mainImages?.length || p.mainImageCount || 0,
          tags: p.tags,
          description: p.description,
          mainImages: p.mainImages,
          detailImages: filterImagesByOrder(p.detailImages || [], p.editedDetailImageOrder),
          reviewImages: filterImagesByOrder(p.reviewImages || [], p.editedReviewImageOrder),
          infoImages: p.infoImages,
          noticeMeta: meta.noticeMeta,
          attributeMeta: meta.attributeMeta,
          aiDisplayName: p.editedDisplayProductName,
          aiSellerName: p.editedSellerProductName,
          categoryConfidence: p.categoryConfidence,
          // 자동 생성값 그대로면 override 를 비워 서버에서 옵션값과 꼬리 spec 을 동기화.
          // 사용자가 직접 편집한 경우에만 override 로 핀(pin) 해서 보존.
          displayProductNameOverride: (p.editedDisplayProductName && p.editedDisplayProductName !== p.autoGeneratedDisplayName)
            ? p.editedDisplayProductName
            : undefined,
          noticeValuesOverride: p.editedNoticeValues,
          attributeValuesOverride: p.editedAttributeValues,
          buyOptionValuesOverride: (() => {
            const w = resolveAgriWeight(p.editedDisplayProductName, p.name, p.editedAgriWeight);
            const merged: Record<string, string> = { ...(p.editedBuyOptionValues || {}) };
            if (w) merged['농산물 중량'] = w;
            return Object.keys(merged).length > 0 ? merged : undefined;
          })(),
          descriptionOverride: p.editedDescription,
          storyParagraphsOverride: p.editedStoryParagraphs,
          reviewTextsOverride: p.editedReviewTexts,
          contentBlocksOverride: p.editedContentBlocks,
          preUploadedUrls: cached ? {
            mainImageUrls: cached.mainImageUrls || [],
            // ★ 사용자 선택(editedDetailImageOrder/editedReviewImageOrder) 반영 — 필터 외 이미지 절대 노출 금지
            // filter(Boolean): 사전업로드 실패로 빈 슬롯이 생긴 경우 제거
            detailImageUrls: filterImagesByOrder(cached.detailImageUrls || [], p.editedDetailImageOrder).filter(Boolean),
            reviewImageUrls: filterImagesByOrder(cached.reviewImageUrls || [], p.editedReviewImageOrder).filter(Boolean),
            infoImageUrls: cached.infoImageUrls || [],
          } : buildPreflightPlaceholderUrls(p),
        };
      });

      // 이미지 타임스탬프 수집
      const imageTimestamps: Record<string, number> = {};
      for (const p of selectedProds) {
        const cached = currentCache[p.uid];
        if (cached?.uploadedAt) imageTimestamps[p.uid] = cached.uploadedAt;
      }

      // ⚠️ 클라이언트 타임아웃 60s (서버 maxDuration=25s 보다 여유 있게).
      // 이전엔 fetch 가 무한 hang 가능 → preflightPhase='running' 영구 stuck.
      const res = await fetch('/api/megaload/products/bulk-register/preflight', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(60_000),
        body: JSON.stringify({
          products: batchProducts,
          deliveryInfo: {
            deliveryCompanyCode: 'CJGLS',
            deliveryChargeType,
            deliveryCharge: deliveryChargeType === 'FREE' ? 0 : deliveryCharge,
            freeShipOverAmount: deliveryChargeType === 'CONDITIONAL_FREE' ? freeShipOverAmount : 0,
            deliveryChargeOnReturn: returnCharge,
            outboundShippingPlaceCode: selectedOutbound,
          },
          returnInfo: {
            returnCenterCode: selectedReturn,
            returnCharge,
            companyContactNumber: contactNumber,
            afterServiceContactNumber: contactNumber,
            afterServiceInformation: '상품 이상 시 고객센터로 연락 바랍니다.',
          },
          stock: 999,
          contactNumber,
          noticeOverrides: Object.keys(noticeOverrides).length > 0 ? noticeOverrides : undefined,
          preventionConfig: preventionConfig.enabled ? preventionConfig : undefined,
          categoryMetaCache,
          imageTimestamps,
        }),
      });

      if (res.ok) {
        const data = await res.json();
        setPreflightResults(data.results || {});
        setPreflightStats(data.stats || null);
        setPreflightDurationMs(data.durationMs || 0);
        if (data.categoryMeta) setCategoryMetaCache(prev => mergeCategoryMeta(prev, data.categoryMeta));
        setPreflightPhase('complete');
      } else {
        const errData = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        console.error('[preflight] Server error:', res.status, errData.error);
        setPreflightErrorReason(`서버 오류 (${res.status}): ${errData.error || '응답 없음'}`);
        setPreflightPhase('error');
      }
    } catch (err) {
      const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      console.error('[preflight] ' + (isTimeout ? 'Timeout (60s)' : 'Error') + ':', err);
      setPreflightErrorReason(isTimeout
        ? '서버 응답 60초 초과 (timeout). 네트워크/서버 상태 확인 후 재시도.'
        : `네트워크 오류: ${err instanceof Error ? err.message : String(err)}`);
      setPreflightPhase('error');
    }
  // imagePreuploadCache는 ref로 읽으므로 deps에서 제거 — stale closure 완전 방지
  }, [products, categoryMetaCache, deliveryChargeType, deliveryCharge, freeShipOverAmount, returnCharge, selectedOutbound, selectedReturn, contactNumber, noticeOverrides, preventionConfig, autoMatchingProgress]);

  // ---- Canary ----
  const handleCanary = useCallback(async (targetUid: string) => {
    const product = products.find(p => p.uid === targetUid);
    if (!product) return;

    setCanaryPhase('running');
    setCanaryResult(null);

    try {
      const meta = categoryMetaCache[product.editedCategoryCode] || { noticeMeta: [], attributeMeta: [] };
      const cached = imagePreuploadCacheRef.current[product.uid];

      const res = await fetch('/api/megaload/products/bulk-register/canary', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          product: {
            uid: product.uid,
            productCode: product.productCode,
            folderPath: product.folderPath,
            name: product.editedName,
            sourceName: product.name,
            sourceUrl: product.sourceUrl,
            categoryPath: product.editedCategoryName,
            brand: product.editedBrand,
            sellingPrice: product.editedSellingPrice,
            sourcePrice: product.sourcePrice,
            categoryCode: product.editedCategoryCode,
            tags: product.tags,
            description: product.description,
            mainImages: product.mainImages,
            detailImages: filterImagesByOrder(product.detailImages || [], product.editedDetailImageOrder),
            reviewImages: filterImagesByOrder(product.reviewImages || [], product.editedReviewImageOrder),
            infoImages: product.infoImages,
            noticeMeta: meta.noticeMeta,
            attributeMeta: meta.attributeMeta,
            aiDisplayName: product.editedDisplayProductName,
            aiSellerName: product.editedSellerProductName,
            // 자동 생성값 그대로면 override 를 비워 서버에서 옵션값과 꼬리 spec 을 동기화.
            displayProductNameOverride: (product.editedDisplayProductName && product.editedDisplayProductName !== product.autoGeneratedDisplayName)
              ? product.editedDisplayProductName
              : undefined,
            noticeValuesOverride: product.editedNoticeValues,
            attributeValuesOverride: product.editedAttributeValues,
            // 실제 등록·프리플라이트와 같은 구매옵션 값(검수 입력 + 농산물 중량) — 빠지면 카나리만 중량 미확정으로 실패.
            buyOptionValuesOverride: (() => {
              const w = resolveAgriWeight(product.editedDisplayProductName, product.name, product.editedAgriWeight);
              const merged: Record<string, string> = { ...(product.editedBuyOptionValues || {}) };
              if (w) merged['농산물 중량'] = w;
              return Object.keys(merged).length > 0 ? merged : undefined;
            })(),
            descriptionOverride: product.editedDescription,
            storyParagraphsOverride: product.editedStoryParagraphs,
            reviewTextsOverride: product.editedReviewTexts,
            contentBlocksOverride: product.editedContentBlocks,
            preUploadedUrls: cached ? {
              mainImageUrls: cached.mainImageUrls || [],
              // ★ Canary도 사용자 선택 반영 + 사전업로드 실패 슬롯 제거
              detailImageUrls: filterImagesByOrder(cached.detailImageUrls || [], product.editedDetailImageOrder).filter(Boolean),
              reviewImageUrls: filterImagesByOrder(cached.reviewImageUrls || [], product.editedReviewImageOrder).filter(Boolean),
              infoImageUrls: cached.infoImageUrls || [],
            } : undefined,
          },
          deliveryInfo: {
            deliveryCompanyCode: 'CJGLS',
            deliveryChargeType,
            deliveryCharge: deliveryChargeType === 'FREE' ? 0 : deliveryCharge,
            freeShipOverAmount: deliveryChargeType === 'CONDITIONAL_FREE' ? freeShipOverAmount : 0,
            deliveryChargeOnReturn: returnCharge,
            outboundShippingPlaceCode: selectedOutbound,
          },
          returnInfo: {
            returnCenterCode: selectedReturn,
            returnCharge,
            companyContactNumber: contactNumber,
            afterServiceContactNumber: contactNumber,
            afterServiceInformation: '상품 이상 시 고객센터로 연락 바랍니다.',
          },
          stock: 999,
          noticeOverrides: Object.keys(noticeOverrides).length > 0 ? noticeOverrides : undefined,
          preventionConfig: preventionConfig.enabled ? preventionConfig : undefined,
          thirdPartyImageUrls: savedThirdPartyUrls.length > 0
            ? savedThirdPartyUrls
            : thirdPartyImages.length > 0
              ? (await uploadScannedImages(thirdPartyImages, thirdPartyImages.length, preventionConfig.enabled ? preventionConfig.sellerBrand : undefined)).filter(Boolean)
              : undefined,
        }),
      });

      const data = await res.json() as CanaryResult;
      setCanaryResult(data);
      setCanaryPhase(data.success ? 'complete' : 'error');
    } catch (err) {
      console.error('[canary] Error:', err);
      setCanaryResult({
        success: false,
        phases: [],
        cleanedUp: false,
        error: err instanceof Error ? err.message : '카나리 테스트 실패',
      });
      setCanaryPhase('error');
    }
  }, [products, categoryMetaCache, deliveryChargeType, deliveryCharge, freeShipOverAmount, returnCharge, selectedOutbound, selectedReturn, contactNumber, noticeOverrides, preventionConfig]);

  // ---- Auto-trigger preflight after deep validation + image upload complete ----
  // handlePreflight는 imagePreuploadCacheRef로 최신 캐시를 읽으므로
  // stale closure 문제 없이 항상 최신 이미지 URL을 사용
  useEffect(() => {
    if (
      validationPhase === 'complete' &&
      (imagePreuploadProgress.phase === 'complete' || imagePreuploadProgress.phase === 'idle' || imagePreuploadProgress.phase === 'uploading') &&
      preflightPhase === 'idle' &&
      step === 2
    ) {
      handlePreflight();
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [validationPhase, imagePreuploadProgress.phase, preflightPhase, step]);

  // ---- Load shipping info (stale-while-revalidate) ----
  // localStorage 캐시(10분)로 새로고침 시 즉시 표시 + 백그라운드 revalidate.
  // Coupang shipping API 호출 빈도 95%↓.
  useEffect(() => {
    let cancelled = false;
    const CACHE_KEY = 'megaload:shipping-info';
    const CACHE_TTL_MS = 10 * 60 * 1000;
    type ShippingCache = {
      outboundShippingPlaces: { outboundShippingPlaceCode: string; placeName: string; placeAddresses: string }[];
      returnShippingCenters: { returnCenterCode: string; shippingPlaceName: string; deliverCode: string; returnAddress: string }[];
      cachedAt: number;
    };

    const readCache = (): ShippingCache | null => {
      try {
        const raw = typeof window !== 'undefined' ? window.localStorage.getItem(CACHE_KEY) : null;
        if (!raw) return null;
        const parsed = JSON.parse(raw) as ShippingCache;
        if (!parsed?.cachedAt) return null;
        return parsed;
      } catch { return null; }
    };

    const writeCache = (data: Omit<ShippingCache, 'cachedAt'>) => {
      try {
        if (typeof window === 'undefined') return;
        window.localStorage.setItem(
          CACHE_KEY,
          JSON.stringify({ ...data, cachedAt: Date.now() }),
        );
      } catch { /* quota exceeded 등 — 무시 */ }
    };

    const applyData = (data: ShippingCache) => {
      if (cancelled) return;
      setShippingPlaces(data.outboundShippingPlaces || []);
      setReturnCenters(data.returnShippingCenters || []);
      if (data.outboundShippingPlaces?.length > 0) {
        setSelectedOutbound(data.outboundShippingPlaces[0].outboundShippingPlaceCode);
      }
      if (data.returnShippingCenters?.length > 0) {
        setSelectedReturn(data.returnShippingCenters[0].returnCenterCode);
      }
    };

    // 1) 캐시 즉시 반영 (있으면 spinner 안 보임)
    const cached = readCache();
    const cacheFresh = cached && (Date.now() - cached.cachedAt < CACHE_TTL_MS);
    if (cached) {
      applyData(cached);
      setLoadingShipping(false);
      setShippingError('');
    } else {
      setLoadingShipping(true);
      setShippingError('');
    }

    // 2) fresh 면 fetch 자체 스킵, stale 또는 미캐시면 백그라운드 fetch
    if (cacheFresh) return () => { cancelled = true; };

    (async () => {
      try {
        const res = await fetch('/api/megaload/products/bulk-register/shipping-info', {
          signal: AbortSignal.timeout(30000),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '물류 정보 조회 실패');
        if (cancelled) return;
        applyData({ ...data, cachedAt: Date.now() });
        writeCache({
          outboundShippingPlaces: data.outboundShippingPlaces || [],
          returnShippingCenters: data.returnShippingCenters || [],
        });
        setShippingError('');
      } catch (err) {
        if (cancelled) return;
        // 캐시 있던 경우엔 에러 표시 안 함 (revalidate 실패는 silent)
        if (cached) return;
        const isTimeout = err instanceof DOMException && err.name === 'TimeoutError';
        setShippingError(
          isTimeout
            ? '쿠팡 API 응답 지연 (30초 초과) — Fly.io 프록시 상태를 확인해주세요.'
            : err instanceof Error ? err.message : '물류 정보 조회 실패',
        );
      }
      finally { if (!cancelled) setLoadingShipping(false); }
    })();
    return () => { cancelled = true; };
  }, []);

  // ---- Server folder scan ----
  const handleScan = useCallback(async () => {
    const serverPaths = folderPaths.filter((fp) => !fp.startsWith('browser://'));
    if (serverPaths.length === 0) { setScanError('서버에서 접근 가능한 폴더 경로를 추가해주세요.'); return; }
    if (!selectedOutbound) { setScanError('출고지를 선택해주세요. (쿠팡 Wing에 등록 필요)'); return; }
    if (!selectedReturn) { setScanError('반품지를 선택해주세요. (쿠팡 Wing에 등록 필요)'); return; }

    setScanning(true); setScanError('');
    try {
      // PERF: 여러 폴더 경로를 병렬 스캔 (이전엔 순차 for 루프)
      const scanResults = await Promise.allSettled(
        serverPaths.map(async (fp) => {
          const res = await fetch(`/api/megaload/products/bulk-register?folderPath=${encodeURIComponent(fp)}`);
          const data = await res.json();
          if (!res.ok) throw new Error(`[${fp}] ${data.error || '스캔 실패'}`);
          return { fp, data };
        }),
      );

      const failures = scanResults
        .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
        .map((r) => r.reason instanceof Error ? r.reason.message : String(r.reason));
      if (failures.length > 0) throw new Error(failures.join(' / '));

      const allEditableProducts: EditableProduct[] = [];
      let latestBrackets: PriceBracket[] | null = null;
      for (const r of scanResults) {
        if (r.status !== 'fulfilled') continue;
        const { data } = r.value;
        if (data.brackets) latestBrackets = data.brackets;
        const editableProducts: EditableProduct[] = (data.products as PreviewProduct[]).map((p) => {
          const srvBrand = isValidBrand(p.brand) ? p.brand : extractBrandFromName(p.name);
          return {
            ...p, uid: `${p.folderPath}::${p.productCode}`,
            brand: srvBrand, // ★ 검증 통과한 brand만 저장 (오염 원본 차단)
            editedName: `${srvBrand} ${p.productCode}`, editedBrand: srvBrand.slice(0, 2),
            editedSellingPrice: p.sellingPrice, editedDisplayProductName: '', // SEO 자동 생성 대기
            editedCategoryCode: '', editedCategoryName: '',
            categoryConfidence: 0, categorySource: '', selected: true, status: 'pending' as const,
          };
        });
        allEditableProducts.push(...editableProducts);
      }

      if (latestBrackets) setBrackets(latestBrackets);
      setProducts(allEditableProducts);
      setStep(2);
      runAutoCategory(allEditableProducts);
    } catch (err) { setScanError(err instanceof Error ? err.message : '스캔 실패'); }
    finally { setScanning(false); }
  }, [folderPaths, selectedOutbound, selectedReturn, runAutoCategory]);

  // ---- Price recalc ----
  const recalcPrices = useCallback((newBrackets: PriceBracket[]) => {
    setBrackets(newBrackets);
    setProducts((prev) => prev.map((p) => {
      const bracket = newBrackets.find((b) => p.sourcePrice >= b.minPrice && p.sourcePrice < (b.maxPrice ?? Infinity));
      const rate = bracket ? bracket.marginRate : 25;
      const sellingPrice = Math.ceil((p.sourcePrice * (1 + rate / 100)) / 100) * 100;
      // 정가(할인표시용)도 판매가에 비례해 재계산 — 스캔 시 공식(판매가×1.5)과 동일하게 유지.
      // 이렇게 해야 공격적 프리셋으로 판매가를 올려도 정가>판매가가 유지돼 할인 배지가 사라지지 않는다.
      const editedOriginalPrice = Math.ceil((sellingPrice * 1.5) / 100) * 100;
      return { ...p, editedSellingPrice: sellingPrice, sellingPrice, editedOriginalPrice };
    }));
  }, []);

  // ---- Category search ----
  const handleSearchCategory = useCallback(async () => {
    if (!categoryKeyword.trim()) return;
    setSearchingCategory(true);
    try {
      const res = await fetch(`/api/megaload/products/bulk-register/search-category?keyword=${encodeURIComponent(categoryKeyword)}`);
      const data = await res.json();
      if (data.items) setCategoryResults(data.items);
    } catch { /* ignore */ }
    finally { setSearchingCategory(false); }
  }, [categoryKeyword]);

  const selectCategory = useCallback((cat: CategoryItem) => {
    // 사용자 학습: 이번 수정한 케이스를 Supabase 에 저장 (다음 등록 시 같은 패턴 즉시 적용)
    const saveToLearning = (productName: string, original?: { code: string; path: string; confidence: number }) => {
      // fire-and-forget — 응답 안 기다림
      fetch('/api/megaload/categories/corrections', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          productName,
          correctedCode: cat.id,
          correctedPath: cat.path || cat.name,
          originalCode: original?.code,
          originalPath: original?.path,
          originalConfidence: original?.confidence,
        }),
      }).catch(() => { /* ignore — 학습 실패는 등록 막지 않음 */ });
    };

    // 카테고리가 실제로 바뀐 상품은 노출상품명/본문/리뷰텍스트를 비워서
    // 새 카테고리 기준으로 재생성되도록 한다. 옛 카테고리(예: 전자기기) 본문이
    // 새 카테고리(예: 사과) 상품에 그대로 남는 문제를 차단.
    // persuasion-engine 의 generatePersuasionContent 는 categoryPath 를
    // 시드와 변수풀 양쪽에 사용하므로 1.6만 카테고리 전부 자동 적용된다.
    const resetCategoryDerivedFields = (p: EditableProduct, nextCode: string): EditableProduct => {
      const categoryChanged = p.editedCategoryCode && p.editedCategoryCode !== nextCode;
      if (!categoryChanged) return p;
      return {
        ...p,
        editedDisplayProductName: '',
        editedSellerProductName: '',
        editedStoryParagraphs: [],
        editedReviewTexts: [],
        editedContentBlocks: [],
        // 카테고리별 고시정보/속성은 카테고리가 바뀌면 스키마 자체가 달라지므로 폐기
        editedNoticeValues: {},
        editedAttributeValues: {},
      };
    };

    if (categorySearchTarget === 'bulk') {
      setProducts((prev) => prev.map((p) => {
        if (!p.selected) return p;
        // 학습 저장 (각 상품별)
        saveToLearning(p.name, p.editedCategoryCode ? {
          code: p.editedCategoryCode,
          path: p.editedCategoryName,
          confidence: p.categoryConfidence ?? 0,
        } : undefined);
        const reset = resetCategoryDerivedFields(p, cat.id);
        return { ...reset, editedCategoryCode: cat.id, editedCategoryName: cat.path || cat.name, categoryConfidence: 1, categorySource: 'manual', categoryReviewed: true };
      }));
    } else if (categorySearchTarget) {
      setProducts((prev) => prev.map((p) => {
        if (p.uid !== categorySearchTarget) return p;
        // 학습 저장
        saveToLearning(p.name, p.editedCategoryCode ? {
          code: p.editedCategoryCode,
          path: p.editedCategoryName,
          confidence: p.categoryConfidence ?? 0,
        } : undefined);
        const reset = resetCategoryDerivedFields(p, cat.id);
        return { ...reset, editedCategoryCode: cat.id, editedCategoryName: cat.path || cat.name, categoryConfidence: 1, categorySource: 'manual', categoryReviewed: true };
      }));
    }
    setCategorySearchTarget(null); setCategoryResults([]); setCategoryKeyword('');
    // 수동 카테고리 지정 후 → displayName/본문 비어있는 상품에 자동 재생성 트리거
    // runTitleGeneration 과 runContentGeneration 모두 빈 값 체크가 있어
    // 카테고리가 바뀌지 않은 상품은 건드리지 않는다.
    setTimeout(() => {
      const latest = productsRef.current;
      runTitleGeneration(latest);
      runContentGeneration(latest);
    }, 100);
  }, [categorySearchTarget, runTitleGeneration, runContentGeneration]);

  // ---- Toggle / update ----
  const toggleProduct = useCallback((uid: string) => {
    setProducts((prev) => prev.map((p) => p.uid === uid ? { ...p, selected: !p.selected } : p));
  }, []);

  const toggleAll = useCallback(() => {
    setProducts((prev) => {
      const allSelected = prev.every((p) => p.selected);
      return prev.map((p) => ({ ...p, selected: !allSelected }));
    });
  }, []);

  const updateField = useCallback((uid: string, field: string, value: string | number | boolean | string[] | number[] | Record<string, string>) => {
    setProducts((prev) => prev.map((p) => p.uid === uid ? { ...p, [field]: value } : p));
  }, []);

  // ---- Image reorder / remove ----
  const handleReorderImages = useCallback((uid: string, newOrder: string[]) => {
    setProducts((prev) => prev.map((p) => {
      if (p.uid !== uid) return p;
      // Browser mode: newOrder는 objectUrl 배열 → scannedMainImages를 URL 순서에 맞게 재배열
      if (p.scannedMainImages && p.scannedMainImages.length > 0) {
        const reordered = newOrder
          .map(url => p.scannedMainImages!.find(img => img.objectUrl === url))
          .filter((img): img is NonNullable<typeof img> => !!img);
        // 매핑 실패 시 (URL 불일치) 기존 순서 유지
        if (reordered.length === 0) return p;
        return {
          ...p,
          scannedMainImages: reordered,
          mainImageCount: reordered.length,
          mainImageManuallyReordered: true,
        };
      }
      return { ...p, mainImages: newOrder, mainImageManuallyReordered: true };
    }));
    // Also update preupload cache (server mode only — browser mode는 cache 없음)
    // uploadedAt도 갱신 — 재배열 후 캐시 만료로 원본 순서 폴백 방지
    setImagePreuploadCache((prev) => {
      const cached = prev[uid];
      if (!cached) return prev;
      return { ...prev, [uid]: { ...cached, mainImageUrls: newOrder, uploadedAt: Date.now() } };
    });
  }, []);

  // ---- 호버 사전 워밍: 상품 행 hover 시 detail/review objectURL 백그라운드 생성 ----
  // 패널 열기 전에 미리 준비 → 패널 진입 시 캐시 hit → 즉시 표시
  const prewarmTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const prewarmedRef = useRef<Set<string>>(new Set());

  const handlePrewarmProduct = useCallback((uid: string) => {
    if (prewarmedRef.current.has(uid)) return; // 이미 워밍 완료
    if (prewarmTimersRef.current.has(uid)) return; // 이미 예약됨

    // 100ms 디바운스 — 빠르게 지나가는 호버는 무시 (마우스-패스 방지)
    const timer = setTimeout(async () => {
      prewarmTimersRef.current.delete(uid);
      const product = productsRef.current.find(p => p.uid === uid);
      if (!product) return;

      const imgs = [
        ...(product.scannedDetailImages ?? []),
        ...(product.scannedReviewImages ?? []),
      ];
      if (imgs.length === 0) {
        prewarmedRef.current.add(uid);
        return;
      }
      // 이미 모두 캐시됐으면 skip
      if (imgs.every(img => img.objectUrl)) {
        prewarmedRef.current.add(uid);
        return;
      }

      // 병렬 워커 6개로 백그라운드 생성 — 메인스레드에 부담 적음
      const { ensureObjectUrl } = await import('@/lib/megaload/services/client-folder-scanner');
      const CONC = 6;
      let nextIdx = 0;
      const worker = async () => {
        while (true) {
          const i = nextIdx++;
          if (i >= imgs.length) return;
          try { await ensureObjectUrl(imgs[i]); }
          catch { /* skip */ }
        }
      };
      try {
        await Promise.all(
          Array.from({ length: Math.min(CONC, imgs.length) }, () => worker()),
        );
        prewarmedRef.current.add(uid);
      } catch { /* skip */ }
    }, 100);

    prewarmTimersRef.current.set(uid, timer);
  }, []);

  const handlePrewarmCancel = useCallback((uid: string) => {
    const timer = prewarmTimersRef.current.get(uid);
    if (timer) {
      clearTimeout(timer);
      prewarmTimersRef.current.delete(uid);
    }
  }, []);

  // ---- Auto-exclude 토글: 자동 제외 권장 이미지를 강제 포함시키거나 다시 제외시킴 ----
  // 서버 모드(scannedMainImages 없고 mainImages만 있음): 토글이 아닌 단순 제거로 폴백.
  //   (서버 모드는 file handle/objectUrl이 없어 토글 후 복원이 어려우므로 제거가 유일한 안전 동작)
  const handleToggleAutoExclude = useCallback((uid: string, imageIndex: number) => {
    setProducts((prev) => prev.map((p) => {
      if (p.uid !== uid) return p;
      // 서버 모드 폴백 — scannedMainImages 없이 mainImages만 있는 경우
      if ((!p.scannedMainImages || p.scannedMainImages.length === 0) && p.mainImages && p.mainImages.length > 0) {
        if (imageIndex < 0 || imageIndex >= p.mainImages.length) return p;
        const newMain = [...p.mainImages];
        newMain.splice(imageIndex, 1);
        console.info(`[manual-exclude] ${p.productCode}: 서버 모드 - mainImages[${imageIndex}] 제거 (토글→제거 폴백)`);
        return { ...p, mainImages: newMain, mainImageCount: newMain.length };
      }
      if (!p.scannedMainImages || imageIndex < 0 || imageIndex >= p.scannedMainImages.length) return p;
      const newScanned = [...p.scannedMainImages];
      const target = newScanned[imageIndex];
      if (target.autoExcludeReason) {
        // 사용자가 강제 포함 — 사유 제거
        const { autoExcludeReason: _r, autoExcludeDetail: _d, ...rest } = target;
        newScanned[imageIndex] = rest;
      } else {
        // 사용자가 수동 제외 — 'low_score'로 태깅
        newScanned[imageIndex] = { ...target, autoExcludeReason: 'low_score', autoExcludeDetail: 'manual' };
      }
      return { ...p, scannedMainImages: newScanned };
    }));
  }, []);

  // ---- 리뷰 이미지를 대표 이미지로 promote 토글 ----
  // scannedMainImages 끝에 ScannedImageFile 복사본을 append (promotedFromReview 마커 부착).
  // 등록 파이프라인은 scannedMainImages 만 보면 되므로 별도 분기 불필요.
  // 속도 최적화: setState 전에 objectURL 선확보 → 패널 useEffect가 fast-path 탐 → 즉시 표시.
  const handleTogglePromoteReview = useCallback(async (uid: string, reviewIndex: number) => {
    const product = productsRef.current.find(p => p.uid === uid);
    if (!product?.scannedReviewImages || reviewIndex < 0 || reviewIndex >= product.scannedReviewImages.length) return;

    const scannedMain = product.scannedMainImages ?? [];
    const existingPromotedAt = scannedMain.findIndex((img) => img.promotedFromReview === reviewIndex);

    // 제거 케이스 — 즉시 setState
    if (existingPromotedAt >= 0) {
      setProducts((prev) => prev.map((p) => {
        if (p.uid !== uid) return p;
        const cur = p.scannedMainImages ?? [];
        const idx = cur.findIndex((img) => img.promotedFromReview === reviewIndex);
        if (idx < 0) return p;
        const newScanned = [...cur];
        newScanned.splice(idx, 1);
        return {
          ...p,
          scannedMainImages: newScanned,
          mainImageCount: newScanned.length,
          mainImageManuallyReordered: true,
        };
      }));
      return;
    }

    // 추가 케이스 — objectURL 선확보 후 setState (캐시 hit 보장 → 즉시 표시)
    const reviewImg = product.scannedReviewImages[reviewIndex];
    if (!reviewImg.objectUrl) {
      try {
        const { ensureObjectUrl } = await import('@/lib/megaload/services/client-folder-scanner');
        await ensureObjectUrl(reviewImg);
      } catch { /* fallback to lazy load in panel useEffect */ }
    }

    setProducts((prev) => prev.map((p) => {
      if (p.uid !== uid) return p;
      if (!p.scannedReviewImages || reviewIndex < 0 || reviewIndex >= p.scannedReviewImages.length) return p;
      const cur = p.scannedMainImages ?? [];
      // 동시 클릭 race 가드
      if (cur.some((img) => img.promotedFromReview === reviewIndex)) return p;
      const promoted: import('@/lib/megaload/services/client-folder-scanner').ScannedImageFile = {
        ...p.scannedReviewImages[reviewIndex],
        autoExcludeReason: undefined,
        autoExcludeDetail: undefined,
        promotedFromReview: reviewIndex,
      };
      const newScanned = [...cur, promoted];
      return {
        ...p,
        scannedMainImages: newScanned,
        mainImageCount: newScanned.length,
        mainImageManuallyReordered: true,
      };
    }));
  }, []);

  const handleRemoveImage = useCallback((uid: string, imageIndex: number) => {
    setProducts((prev) => prev.map((p) => {
      if (p.uid !== uid) return p;
      const update: Partial<EditableProduct> = {};
      // Browser mode: scannedMainImages 기준으로 제거
      if (p.scannedMainImages && p.scannedMainImages.length > 0) {
        const newScanned = [...p.scannedMainImages];
        newScanned.splice(imageIndex, 1);
        update.scannedMainImages = newScanned;
        update.mainImageCount = newScanned.length;
      }
      // Server mode: mainImages 기준으로 제거
      if (p.mainImages && p.mainImages.length > 0) {
        const newMainImages = [...p.mainImages];
        newMainImages.splice(imageIndex, 1);
        update.mainImages = newMainImages;
        if (!p.scannedMainImages?.length) update.mainImageCount = newMainImages.length;
      }
      return { ...p, ...update };
    }));
    setImagePreuploadCache((prev) => {
      const cached = prev[uid];
      if (!cached) return prev;
      const newUrls = [...cached.mainImageUrls];
      newUrls.splice(imageIndex, 1);
      return { ...prev, [uid]: { ...cached, mainImageUrls: newUrls } };
    });
  }, []);

  // ---- Get detail image URLs for a product ----
  const getDetailImageUrls = useCallback((uid: string): string[] => {
    // 1. 캐시된 CDN URL (ref로 항상 최신값)
    const cached = imagePreuploadCacheRef.current[uid];
    if (cached?.mainImageUrls?.length) return cached.mainImageUrls;
    // 2. scannedMainImages의 objectUrl (브라우저 모드)
    const product = products.find(p => p.uid === uid);
    if (product?.scannedMainImages?.length) {
      const urls = product.scannedMainImages
        .map(img => img.objectUrl)
        .filter((u): u is string => !!u);
      if (urls.length > 0) return urls;
    }
    // 3. 서버 모드 로컬 경로
    if (product?.mainImages?.length) {
      return product.mainImages.map(p =>
        p.startsWith('http') || p.startsWith('blob:') ? p : `/api/megaload/products/bulk-register/serve-image?path=${encodeURIComponent(p)}`
      );
    }
    return [];
  }, [products]);

  // ---- Register ----
  const handleRegister = useCallback(async () => {
    // #15 등록 버튼 가드: 검증 중 또는 자동매칭 진행 중이면 차단
    if (validating || autoMatchingProgress) {
      alert(validating ? '검증이 진행 중입니다. 완료 후 다시 시도해주세요.' : '카테고리 자동매칭이 진행 중입니다. 완료 후 다시 시도해주세요.');
      return;
    }

    const selectedProducts = products.filter((p) => p.selected && p.editedCategoryCode && p.validationStatus !== 'error');
    if (selectedProducts.length === 0) { alert('등록 가능한 선택 상품이 없습니다. (카테고리 미지정 또는 검증 오류)'); return; }

    // ─── Low-confidence 매칭 가드 ───
    // 자동 매칭 confidence < 0.85 이거나 source 가 'auto' 인 상품은 사용자 확인 필요.
    // "확인 필요" 상품이 있으면 등록 차단 + 목록 alert.
    const LOW_CONFIDENCE_THRESHOLD = 0.85;
    const unverified = selectedProducts.filter((p) => {
      // 사용자가 수동 지정했거나 학습된 매칭은 확인 완료로 간주
      if (p.categorySource === 'manual' || p.categorySource === 'learned' || p.categoryReviewed === true) return false;
      // confidence 가 임계값 미만이면 미확인
      const conf = p.categoryConfidence ?? 0;
      return conf < LOW_CONFIDENCE_THRESHOLD;
    });
    if (unverified.length > 0) {
      const sample = unverified.slice(0, 3).map(p => `· ${p.name.slice(0, 40)} (신뢰도 ${((p.categoryConfidence ?? 0) * 100).toFixed(0)}%)`).join('\n');
      const more = unverified.length > 3 ? `\n... 외 ${unverified.length - 3}개` : '';
      alert(`자동 카테고리 매칭 신뢰도가 낮은 상품 ${unverified.length}개가 있습니다. 카테고리를 직접 확인하거나 다시 지정해 주세요.\n\n${sample}${more}`);
      return;
    }

    // ─── 필수 구매옵션(buyOption) 미확정 가드 ───
    // ⚠️ 자동 추출값은 서버 빌더(option-extractor)에서 계산되므로 클라이언트는 모름.
    //     따라서 "사용자가 명시적으로 빈 값으로 클리어한 경우"만 차단한다.
    //     undefined(=사용자가 안 건드림)는 서버 자동 추출에 맡긴다.
    //     농산물 중량만 예외: 클라이언트에서 resolveAgriWeight()로 사전 판단 가능.
    const buyOptUnresolved: { product: typeof selectedProducts[number]; missing: string[] }[] = [];
    for (const p of selectedProducts) {
      const meta = categoryMetaCache[p.editedCategoryCode];
      const requiredBuy = (meta?.attributeMeta || []).filter(
        (a) => a.required && a.exposed === 'EXPOSED',
      );
      if (requiredBuy.length === 0) continue;
      const override = p.editedBuyOptionValues || {};
      const missing: string[] = [];
      for (const attr of requiredBuy) {
        if (attr.attributeTypeName === '농산물 중량') {
          // 농산물 중량은 사전 판단 가능(원본명·노출명에서 추출 시도). 그래도 안 잡히면 차단.
          if (!resolveAgriWeight(p.editedDisplayProductName, p.name, p.editedAgriWeight)) {
            missing.push('농산물 중량');
          }
          continue;
        }
        // 명시적 클리어("")만 차단. undefined는 서버 자동 추출에 맡긴다.
        const v = override[attr.attributeTypeName];
        if (v !== undefined && !v.trim()) {
          missing.push(attr.attributeTypeName);
        }
      }
      if (missing.length > 0) buyOptUnresolved.push({ product: p, missing });
    }
    if (buyOptUnresolved.length > 0) {
      const sample = buyOptUnresolved.slice(0, 5).map(({ product: p, missing }) =>
        `· ${(p.editedDisplayProductName || p.name).slice(0, 36)} → ${missing.join(', ')}`,
      ).join('\n');
      const more = buyOptUnresolved.length > 5 ? `\n... 외 ${buyOptUnresolved.length - 5}개` : '';
      alert(`필수 구매옵션이 비어 있는 상품 ${buyOptUnresolved.length}개가 있습니다.\n각 상품을 펼쳐 맨 위 "필수 입력"에 값을 넣거나 ↺ 자동값으로 되돌려 주세요.\n\n${sample}${more}`);
      return;
    }

    // (예전 "옵션 자동값 경고" 확인창은 없앴다 — 이제 등록 서버가 네이버 원본 옵션·고시로 중량·수량을
    //  확정하고, 확정 못 한 상품만 임시값 없이 등록에서 뺀다. 검수 화면 "옵션·수량" 열이 미리 보여 준다.)

    setStep(3); setRegistering(true); setIsPaused(false); isPausedRef.current = false; setAccountBlocked(null); setStartTime(Date.now());
    setRegisteredProductIds([]); // 이번 등록 성공분 초기화(실시간 전파 결과 폴링 대상)

    // preupload 완료까지 최대 30초 대기 (state는 ref로 읽어야 stale 방지)
    if (imagePreuploadProgress.phase !== 'complete' && imagePreuploadProgress.phase !== 'idle') {
      const waitStart = Date.now();
      while (Date.now() - waitStart < 30000) {
        await new Promise((r) => setTimeout(r, 500));
        const phase = imagePreuploadProgressRef.current?.phase;
        if (phase === 'complete' || phase === 'idle') break;
      }
    }

    // 서버 maxDuration=90s + PARALLEL_REGISTER=10 설계 일치 (batch/route.ts:25 주석).
    //   30: 3 chunk × ~30s = 90s 빠듯 → 쿠팡 API 지연 시 504 폭주 (전 배치 실패).
    //   10: 1 chunk × ~30s = 30s 여유 마감, 504 안 남. 비용도 절감 (504는 90s 풀 과금).
    const BATCH_SIZE = 10;
    setProducts((prev) => prev.map((p) => p.selected && p.editedCategoryCode ? { ...p, status: 'pending' } : p));

    try {
      const uniqueCategoryCodes = [...new Set(selectedProducts.map((p) => p.editedCategoryCode))];
      const uncachedCodes = uniqueCategoryCodes.filter((c) => !categoryMetaCache[c]);
      const initRes = await fetch('/api/megaload/products/bulk-register/init-job', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ totalCount: selectedProducts.length, categoryCodes: uncachedCodes }),
      });
      const initData = await initRes.json();
      if (!initRes.ok) throw new Error(initData.error || 'Job 초기화 실패');

      const { jobId } = initData;
      const categoryMeta = { ...categoryMetaCache, ...(initData.categoryMeta || {}) };
      // init-job 이 새로 받은 메타를 localStorage 캐시에 즉시 적재 → 같은 카테고리가 들어간
      // 다음 배치 등록은 init-job 라이브 호출 0회 (preflight 와 동일 패턴).
      if (initData.categoryMeta && Object.keys(initData.categoryMeta).length > 0) {
        setCategoryMetaCache((prev) => mergeCategoryMeta(prev, initData.categoryMeta));
      }

      // 제3자 이미지: 저장된 CDN URL 우선 → 없으면 스캔 이미지 업로드
      let thirdPartyImageCdnUrls: string[] = [];
      if (savedThirdPartyUrls.length > 0) {
        thirdPartyImageCdnUrls = [...savedThirdPartyUrls];
        console.info(`[register] 제3자 이미지 ${thirdPartyImageCdnUrls.length}장 (저장된 URL 사용)`);
      } else if (thirdPartyImages.length > 0) {
        try {
          thirdPartyImageCdnUrls = await uploadScannedImages(thirdPartyImages, thirdPartyImages.length, preventionConfig.enabled ? preventionConfig.sellerBrand : undefined);
          thirdPartyImageCdnUrls = thirdPartyImageCdnUrls.filter(Boolean);
          console.info(`[register] 제3자 이미지 ${thirdPartyImageCdnUrls.length}장 업로드 완료`);
        } catch (e) {
          console.warn('[register] 제3자 이미지 업로드 실패:', e);
        }
      }

      const batches: EditableProduct[][] = [];
      for (let i = 0; i < selectedProducts.length; i += BATCH_SIZE) {
        batches.push(selectedProducts.slice(i, i + BATCH_SIZE));
      }
      setBatchProgress({ current: 0, total: batches.length });

      let totalSuccess = 0;
      let totalError = 0;

      // 배치 간 동시 처리 — CHUNK_PARALLEL 개의 배치를 Promise.allSettled 로 동시 호출.
      //   Vercel 함수는 호출당 별개 Lambda 인스턴스 → 메모리 충돌 없음, 함수-시간 합 동일 (비용 영향 0).
      //   쿠팡 API rate limit: CHUNK_PARALLEL × PARALLEL_REGISTER(10) = 동시 createProduct 호출 수.
      //   CHUNK_PARALLEL=2 → 20 동시 = 2 req/sec 평균, 쿠팡 일반 한도 5~10 req/sec 안전 범위.
      //   효과: 10배치 sequential 200초 → 5 라운드 chunk 100초 (50% 단축).
      const CHUNK_PARALLEL = 2;
      let blockedReason: string | null = null;
      let completedBatches = 0;
      let preparedCount = 0;

      for (let cstart = 0; cstart < batches.length; cstart += CHUNK_PARALLEL) {
        if (blockedReason) break;
        // 일시정지: chunk 시작 전에만 대기 (chunk 안 동시 배치들은 한꺼번에 진행)
        while (isPausedRef.current) { await new Promise((r) => setTimeout(r, 500)); }
        if (blockedReason) break;

        const cend = Math.min(cstart + CHUNK_PARALLEL, batches.length);
        const indicesInChunk: number[] = [];
        for (let k = cstart; k < cend; k++) indicesInChunk.push(k);

        await Promise.allSettled(indicesInChunk.map(async (i) => {
        const batch = batches[i];
        const batchUids = new Set(batch.map((p) => p.uid));
        setProducts((prev) => prev.map((p) => batchUids.has(p.uid) ? { ...p, status: 'registering' } : p));

        const batchProducts = [];
        for (const p of batch) {
          const meta = categoryMeta?.[p.editedCategoryCode] || { noticeMeta: [], attributeMeta: [] };
          const product: Record<string, unknown> = {
            uid: p.uid, productCode: p.productCode, folderPath: p.folderPath, name: p.editedName, sourceName: p.name, sourceUrl: p.sourceUrl,
            brand: p.editedBrand, sellingPrice: p.editedSellingPrice, sourcePrice: p.sourcePrice,
            categoryCode: p.editedCategoryCode, categoryPath: p.editedCategoryName, tags: p.tags, description: p.description,
            // 원본 인증(KC 등) → 서버가 카테고리 메타로 grounding 후 등록 payload 에 반영(올인원과 동일 경로)
            sourceCertifications: Array.isArray(p.certifications) && p.certifications.length ? p.certifications : undefined,
            mainImages: p.mainImages,
            detailImages: filterImagesByOrder(p.detailImages || [], p.editedDetailImageOrder),
            reviewImages: filterImagesByOrder(p.reviewImages || [], p.editedReviewImageOrder),
            infoImages: p.infoImages,
            noticeMeta: meta.noticeMeta, attributeMeta: meta.attributeMeta,
          };
          // per-product overrides
          if (p.editedDisplayProductName) {
            // aiDisplayName 은 항상 전달(노출명 컨텍스트 보존), override 는 사용자가 자동값을 손본 경우에만 핀.
            product.aiDisplayName = p.editedDisplayProductName;
            if (p.editedDisplayProductName !== p.autoGeneratedDisplayName) {
              product.displayProductNameOverride = p.editedDisplayProductName;
            }
          }
          if (p.editedSellerProductName) product.aiSellerName = p.editedSellerProductName;
          if (p.editedManufacturer) product.manufacturerOverride = p.editedManufacturer;
          if (p.editedOriginalPrice) product.originalPrice = p.editedOriginalPrice;
          if (p.editedItemName) product.itemNameOverride = p.editedItemName;
          if (p.editedUnitCount !== undefined) product.unitCountOverride = p.editedUnitCount;
          if (p.editedStock !== undefined) product.stockOverride = p.editedStock;
          if (p.editedMaxBuyPerPerson) product.maxBuyPerPersonOverride = p.editedMaxBuyPerPerson;
          if (p.editedShippingDays) product.shippingDaysOverride = p.editedShippingDays;
          if (p.editedTaxType) product.taxType = p.editedTaxType;
          if (p.editedAdultOnly) product.adultOnly = p.editedAdultOnly;
          if (p.editedBarcode) product.barcode = p.editedBarcode;
          if (p.editedNoticeValues && Object.keys(p.editedNoticeValues).length > 0) product.noticeValuesOverride = p.editedNoticeValues;
          if (p.editedAttributeValues && Object.keys(p.editedAttributeValues).length > 0) product.attributeValuesOverride = p.editedAttributeValues;
          {
            const agriWeight = resolveAgriWeight(p.editedDisplayProductName, p.name, p.editedAgriWeight);
            const merged: Record<string, string> = { ...(p.editedBuyOptionValues || {}) };
            if (agriWeight) merged['농산물 중량'] = agriWeight;
            if (Object.keys(merged).length > 0) product.buyOptionValuesOverride = merged;
          }
          // 상세페이지 콘텐츠 오버라이드
          if (p.editedDescription !== undefined) product.descriptionOverride = p.editedDescription;
          if (p.editedStoryParagraphs && p.editedStoryParagraphs.length > 0) product.storyParagraphsOverride = p.editedStoryParagraphs;
          if (p.editedReviewTexts && p.editedReviewTexts.length > 0) product.reviewTextsOverride = p.editedReviewTexts;
          if (p.editedContentBlocks && p.editedContentBlocks.length > 0) product.contentBlocksOverride = p.editedContentBlocks;
          // 이미지 타입 정보 전달 (의미적 매칭용)
          if (p.detailImageSelectionMeta?.imageTypes?.length) product.detailImageTypes = p.detailImageSelectionMeta.imageTypes;
          const cached = imagePreuploadCacheRef.current[p.uid];
          // 이미지 사전업로드 캐시는 CDN URL이라 영속 — TTL 검사 안 한다.
          //   과거 30분 TTL을 두면 새로고침 후 세션 복원 + 30분 경과 시점 등록에서
          //   hasCache=false 로 떨어져 mockScanned(handle=null) 폴백을 타고
          //   uploadScannedImages 가 getFile() 호출하다 전멸 → "대표이미지 최소 1장 필요" 오류.
          // 이미지 업로드: 캐시 → 브라우저 업로드 → 서버 업로드 순서
          const hasCache = !!cached?.mainImageUrls?.length;
          const hasScanned = (p.scannedMainImages?.length ?? 0) > 0;
          const hasLocalPaths = (p.mainImages?.length ?? 0) > 0;

          // 이미지 순서 필터링 적용
          const filteredDetail = filterImagesByOrder(p.scannedDetailImages || [], p.editedDetailImageOrder);
          const filteredReview = filterImagesByOrder(p.scannedReviewImages || [], p.editedReviewImageOrder);

          const wmBrand = preventionConfig.enabled ? preventionConfig.sellerBrand : undefined;

          // 세션 복원 후 scannedDetailImages 핸들이 사라진 경우 감지:
          // 캐시에 detail URLs도 없고, scanned 핸들도 없지만, 로컬 경로(detailImages)는 있으면
          // → 해당 카테고리만 서버 업로드로 폴백 (preUploadedUrls에서 제외)
          const detailHandlesLost = filteredDetail.length === 0 && (p.detailImages?.length ?? 0) > 0;
          const reviewHandlesLost = filteredReview.length === 0 && (p.reviewImages?.length ?? 0) > 0;

          if (hasCache) {
            // 자동 제외 권장 이미지 필터링 — 인덱스 기반 (cached와 scannedMainImages는 1:1 정렬).
            // ★ preupload 코드(line 1862~)가 빈 슬롯을 보존하므로 길이가 항상 일치.
            //   사용자가 "제외"한 이미지는 절대 등록되지 않음.
            let mainUrls: string[] = cached.mainImageUrls;
            if (p.scannedMainImages && p.scannedMainImages.length > 0) {
              if (p.scannedMainImages.length !== cached.mainImageUrls.length) {
                // 정상 흐름에서는 발생하지 않음 — 발생 시 진단 로그
                console.warn(`[auto-exclude] ${p.productCode}: scannedMainImages(${p.scannedMainImages.length}) ↔ cached(${cached.mainImageUrls.length}) 길이 불일치 — 짧은 쪽 기준 필터 적용`);
              }
              const len = Math.min(p.scannedMainImages.length, cached.mainImageUrls.length);
              mainUrls = cached.mainImageUrls.filter((_, i) => i >= len || !p.scannedMainImages![i]?.autoExcludeReason);
            }
            // 빈 슬롯(preupload 실패) 제거
            mainUrls = mainUrls.filter(Boolean);
            if (cached.mainImageUrls.length !== mainUrls.length) {
              console.info(`[auto-exclude] ${p.productCode}: 대표이미지 ${cached.mainImageUrls.length - mainUrls.length}장 제외 (자동/수동/실패 합산, 등록 시점)`);
            }
            // 자동 제외 후보만 복원한다. 크기 미달 후보는 아래 실제 파일 검사에서 제외한다.
            if (mainUrls.length === 0 && cached.mainImageUrls.some(Boolean)) {
              const len = Math.min(p.scannedMainImages?.length ?? 0, cached.mainImageUrls.length);
              let reviveIdx = -1;
              for (let i = 0; i < len; i++) {
                if (cached.mainImageUrls[i] && p.scannedMainImages![i]?.autoExcludeDetail !== 'manual'
                  && await isEligibleMainImage(p.scannedMainImages![i])) { reviveIdx = i; break; }
              }
              if (reviveIdx >= 0) {
                mainUrls = [cached.mainImageUrls[reviveIdx]];
                console.warn(`[auto-exclude] ${p.productCode}: 전 대표이미지 제외/실패 → 1장 강제 보존 (#${reviveIdx})`);
              }
            }
            // 이전 실행에서 캐시된 작은 원본 URL도 등록에 사용하지 않는다.
            mainUrls = (await Promise.all(mainUrls.map(async url => {
              const idx = cached.mainImageUrls.indexOf(url);
              const img = p.scannedMainImages?.[idx];
              return img && await isEligibleMainImage(img) ? url : '';
            }))).filter(Boolean);
            // filter(Boolean): 사전업로드 실패로 생긴 빈 슬롯 제거 (drop 후 길이 0이면 핸들 폴백 시도)
            const cachedDetail = cached.detailImageUrls?.length
              ? filterImagesByOrder(cached.detailImageUrls, p.editedDetailImageOrder).filter(Boolean)
              : null;
            const detailUrls = cachedDetail && cachedDetail.length > 0
              ? cachedDetail
              : detailHandlesLost
                ? null // null = 서버 업로드 폴백 (아래에서 preUploadedUrls에서 제외)
                : await uploadScannedImages(filteredDetail, 10, wmBrand);
            const cachedReview = cached.reviewImageUrls?.length
              ? filterImagesByOrder(cached.reviewImageUrls, p.editedReviewImageOrder).filter(Boolean)
              : null;
            const reviewUrls = cachedReview && cachedReview.length > 0
              ? cachedReview
              : reviewHandlesLost
                ? null
                : (includeReviewImages ? await uploadScannedImages(filteredReview, 10, wmBrand) : []);
            const infoUrls = cached.infoImageUrls?.length ? cached.infoImageUrls : await uploadScannedImages(p.scannedInfoImages || [], 10, wmBrand);

            if (detailUrls === null || reviewUrls === null) {
              // 일부 이미지 핸들 유실 → 서버 업로드 혼합 모드:
              // preUploadedUrls에 main만 넣고 detail/review는 로컬 경로로 서버 전송
              console.log(`[register] ${p.productCode}: 세션 복원 → 상세/리뷰 이미지 핸들 유실, 서버 업로드 폴백 (detail=${detailHandlesLost}, review=${reviewHandlesLost})`);
              product.preUploadedUrls = {
                mainImageUrls: mainUrls,
                detailImageUrls: detailUrls ?? [],
                reviewImageUrls: reviewUrls ?? [],
                infoImageUrls: infoUrls,
              };
              // 서버가 detailImageUrls=[]이면 product.detailImages(로컬 경로)를 사용하도록
              // product.detailImages는 이미 line 1911에서 filterImagesByOrder 적용됨
            } else {
              product.preUploadedUrls = { mainImageUrls: mainUrls, detailImageUrls: detailUrls, reviewImageUrls: reviewUrls, infoImageUrls: infoUrls };
            }
          } else if (hasScanned) {
            // 브라우저 모드: scannedMainImages를 직접 업로드 (자동 제외 권장 필터링)
            let filteredMain = p.scannedMainImages!.filter(img => !img.autoExcludeReason);
            if (filteredMain.length !== p.scannedMainImages!.length) {
              console.info(`[auto-exclude] ${p.productCode}: 대표이미지 ${p.scannedMainImages!.length - filteredMain.length}장 자동 제외 (직접 업로드 경로)`);
            }
            // 자동 제외 후보 중 크기 기준을 통과한 이미지만 복원한다.
            if (filteredMain.length === 0 && p.scannedMainImages!.length > 0) {
              for (const img of p.scannedMainImages!) {
                if (img.autoExcludeDetail !== 'manual' && await isEligibleMainImage(img)) {
                  filteredMain = [img];
                  break;
                }
              }
            }
            filteredMain = (await Promise.all(filteredMain.map(async img =>
              await isEligibleMainImage(img) ? img : null))).filter((img): img is ScannedImageFile => img !== null);
            const mainUrls = await uploadScannedImages(filteredMain, 10, wmBrand);
            const detailUrls = detailHandlesLost ? [] : await uploadScannedImages(filteredDetail, 10, wmBrand);
            const reviewUrls = reviewHandlesLost ? [] : (includeReviewImages ? await uploadScannedImages(filteredReview, 10, wmBrand) : []);
            const infoUrls = await uploadScannedImages(p.scannedInfoImages || [], 10, wmBrand);

            if (detailHandlesLost || reviewHandlesLost) {
              console.log(`[register] ${p.productCode}: 핸들 유실 폴백 — detail=${detailHandlesLost}, review=${reviewHandlesLost}`);
            }
            product.preUploadedUrls = { mainImageUrls: mainUrls, detailImageUrls: detailUrls, reviewImageUrls: reviewUrls, infoImageUrls: infoUrls };
          } else if (!hasLocalPaths) {
            // 이미지가 전혀 없는 경우 — 서버에서도 업로드 불가
            console.warn(`[register] ${p.productCode}: 이미지 없음 (cache=${!!hasCache}, scanned=${!!hasScanned}, local=${!!hasLocalPaths})`);
          }
          // hasLocalPaths만 있으면: preUploadedUrls 미설정 → batch API가 서버에서 업로드
          batchProducts.push(product);
          preparedCount++;
          setBatchProgress((prev) => ({ ...prev, phase: `이미지 준비 ${preparedCount}/${selectedProducts.length}개 상품` }));
        }

        setBatchProgress((prev) => ({ ...prev, phase: '쿠팡 등록 요청 중' }));
        try {
          // Vercel 함수 maxDuration 90s + 응답 직렬화 여유 = 클라 timeout 100s.
          //   (5/5 spike 후 메모리 비용 절감 위해 300→90s 단축. 함수가 죽거나
          //   connection 이 끊겨서 응답이 영영 안 오는 경우를 명시적으로 차단.)
          const batchRes = await fetch('/api/megaload/products/bulk-register/batch', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            signal: AbortSignal.timeout(100_000),
            body: JSON.stringify({
              jobId, batchIndex: i,
              deliveryInfo: {
                deliveryCompanyCode: 'CJGLS', deliveryChargeType,
                deliveryCharge: deliveryChargeType === 'FREE' ? 0 : deliveryCharge,
                freeShipOverAmount: deliveryChargeType === 'CONDITIONAL_FREE' ? freeShipOverAmount : 0,
                deliveryChargeOnReturn: returnCharge, outboundShippingPlaceCode: selectedOutbound,
              },
              returnInfo: {
                returnCenterCode: selectedReturn, returnCharge,
                companyContactNumber: contactNumber, afterServiceContactNumber: contactNumber,
                afterServiceInformation: '상품 이상 시 고객센터로 연락 바랍니다.',
              },
              stock: 999, generateAiContent, includeReviewImages,
              noticeOverrides: Object.keys(noticeOverrides).length > 0 ? noticeOverrides : undefined,
              preventionConfig: preventionConfig.enabled ? preventionConfig : undefined,
              products: batchProducts,
              thirdPartyImageUrls: thirdPartyImageCdnUrls.length > 0 ? thirdPartyImageCdnUrls : undefined,
              // 사용자가 고른 전파 대상 채널(빈 배열이면 이번 등록은 전파 안 함).
              targetChannels: fanoutChannelsRef.current,
            }),
          });
          const batchData = await batchRes.json().catch(() => ({}));
          if (batchRes.ok && batchData.results) {
            const batchResults = batchData.results as BatchResult[];
            totalSuccess += batchData.successCount || 0;
            totalError += batchData.errorCount || 0;
            // 성공한 상품의 sh_products.id 수집 → Step3 실시간 전파 결과 폴링 대상
            const okIds = batchResults
              .filter((br) => br.success)
              .map((br) => (br as { productId?: string }).productId)
              .filter((x): x is string => !!x);
            if (okIds.length > 0) {
              setRegisteredProductIds((prev) => [...new Set([...prev, ...okIds])]);
            }
            setProducts((prev) => prev.map((p) => {
              const r = batchResults.find((br) => br.uid === p.uid);
              if (!r) return p;
              return { ...p, status: r.success ? 'success' : 'error', channelProductId: r.channelProductId, errorMessage: r.error, detailedError: r.detailedError, duration: r.duration };
            }));
            // 인증 매칭 실패 — 등록은 성공해도 인증번호 없이 올라간 것이므로 반드시 알린다.
            const cw = batchData.certWarnings as { productCode: string; detail: string; allFailed: boolean }[] | undefined;
            if (cw?.length) {
              const failed = cw.filter((w) => w.allFailed).length;
              setCertWarningNotice(
                `인증정보 미반영 ${cw.length}건`
                + (failed > 0 ? ` — ${failed}건은 "인증대상아님"으로 등록됐습니다. 전기용품·어린이제품 계열이면 쿠팡 윙에서 보완해주세요.` : '')
                + ` (상품코드: ${cw.slice(0, 5).map((w) => w.productCode).join(', ')}${cw.length > 5 ? ` 외 ${cw.length - 5}건` : ''})`,
              );
            }
            // 셀러 계정 차단 감지 — 쿠팡이 계정 자체를 막은 경우 모든 후속 배치도 동일 실패.
            // 첫 발견 시 즉시 중단 + 사용자에게 셀러센터 안내.
            const blockSignals = ['쿠팡 기준에 맞지 않아', '신규 상품을 등록할 수 없', '판매이용 약관'];
            const blocked = batchResults.find((br) => !br.success && br.error
              && blockSignals.some((sig) => br.error!.includes(sig)));
            if (blocked && !blockedReason) {
              // chunk 안에서는 break 불가 — flag 로 외부 chunk loop 종료 신호.
              //   현재 chunk 의 다른 배치는 이미 진행 중이라 완료까지 기다리고, 다음 chunk 부터 중단.
              blockedReason = blocked.error || '쿠팡 셀러 계정이 신규 상품 등록 차단 상태입니다.';
            }
          } else {
            totalError += batch.length;
            const errMsg = batchData.error || `배치 실패 (HTTP ${batchRes.status} ${batchRes.statusText || ''})`;
            setProducts((prev) => prev.map((p) => batchUids.has(p.uid) ? { ...p, status: 'error', errorMessage: errMsg } : p));
          }
        } catch (err) {
          totalError += batch.length;
          const isTimeout = err instanceof DOMException && err.name === 'TimeoutError';
          const msg = isTimeout
            ? '서버 응답 지연 (100초 초과) — 서버 시간 초과 또는 연결 끊김. 다음 배치로 진행.'
            : err instanceof Error ? err.message : '네트워크 오류';
          setProducts((prev) => prev.map((p) => batchUids.has(p.uid) ? { ...p, status: 'error', errorMessage: msg } : p));
        }
        // setBatchProgress 는 chunk 외부에서 일괄 — chunk 안 동시 배치가 같은 setter 호출하면 race.
      })); // ─ Promise.allSettled 닫기

        // chunk 종료 — 진행률 + blocked 체크
        completedBatches = Math.min(cstart + CHUNK_PARALLEL, batches.length);
        setBatchProgress({ current: completedBatches, total: batches.length });
        if (blockedReason) {
          setAccountBlocked(blockedReason);
          break;
        }
      }

      await fetch('/api/megaload/products/bulk-register/complete-job', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId, successCount: totalSuccess, errorCount: totalError }),
      });
    } catch (err) { alert(err instanceof Error ? err.message : '등록 실패'); }
    finally { setRegistering(false); }
  }, [products, deliveryChargeType, deliveryCharge, freeShipOverAmount, returnCharge, selectedOutbound, selectedReturn, contactNumber, generateAiContent, includeReviewImages, noticeOverrides, categoryMetaCache, imagePreuploadProgress.phase, validating, autoMatchingProgress, preventionConfig]);

  // ---- Toggle pause ----
  const togglePause = useCallback(() => {
    const next = !isPaused;
    setIsPaused(next);
    isPausedRef.current = next;
  }, [isPaused]);

  // ---- 실패한 상품만 재등록 ----
  const retryFailed = useCallback(() => {
    // 실패 상품의 상태 초기화 → 다시 등록 대상으로
    setProducts(prev => prev.map(p =>
      p.status === 'error' ? { ...p, status: 'pending' as const, errorMessage: undefined, detailedError: undefined, channelProductId: undefined } : p
    ));
    setBatchProgress({ current: 0, total: 0 });
    setStartTime(null);
    // handleRegister가 status !== 'success'인 상품만 등록
  }, []);

  // ---- 검증(Step 2)으로 돌아가기 ----
  const backToStep2 = useCallback(() => {
    setProducts(prev => prev.map(p =>
      p.status === 'error' ? { ...p, status: 'pending' as const, errorMessage: undefined, detailedError: undefined } : p
    ));
    setStep(2);
    setPreflightPhase('idle');
    setPreflightResults({});
    setPreflightStats(null);
    setBatchProgress({ current: 0, total: 0 });
    setStartTime(null);
  }, []);

  // ---- 에러 카테고리별 quick-fix ─ 해당 에러 상품만 검증 단계로 이동 + 선택 ----
  // 사용자가 Step 3 의 카테고리 badge 클릭 시 호출. 같은 종류 에러를 한 번에 수정.
  const jumpToErrorGroup = useCallback((errorCategory: import('./types').ErrorCategory) => {
    setProducts(prev => prev.map(p => {
      if (p.status === 'error' && p.detailedError?.category === errorCategory) {
        // 이 에러 그룹은 재편집 대상으로 — pending 으로 되돌리고 선택
        return {
          ...p,
          status: 'pending' as const,
          errorMessage: undefined,
          detailedError: undefined,
          selected: true,
        };
      }
      // 다른 에러나 성공 건은 선택 해제 (이번 수정 사이클에서 제외)
      if (p.status === 'success') return { ...p, selected: false };
      if (p.status === 'error') return { ...p, selected: false };
      return p;
    }));
    setStep(2);
    setPreflightPhase('idle');
    setPreflightResults({});
    setPreflightStats(null);
    setBatchProgress({ current: 0, total: 0 });
    setStartTime(null);
  }, []);

  // ---- Reset ----
  const handleReset = useCallback(() => {
    setStep(1); setProducts([]); setFolderPaths([]); setBatchProgress({ current: 0, total: 0 });
    setStartTime(null); setAutoMatchingProgress(null);
    setDryRunResults({}); setImagePreuploadCache({}); setImagePreuploadProgress({ total: 0, done: 0, phase: 'idle' });
    setValidationPhase('idle'); setAutoCategoryRetryCount(0);
    setTitleGenProgress(null); setContentGenProgress(null); setPipelineRan(false);
    setImageFilterProgress({ done: 0, total: 0, phase: 'idle' });
    setStockImageProgress(null);
    setCategoryFailures([]);
    setPreflightPhase('idle'); setPreflightResults({}); setPreflightStats(null); setPreflightDurationMs(0); setPreflightErrorReason(null);
    setCanaryPhase('idle'); setCanaryResult(null);
    // #16 세션 삭제
    try { void clearDraft(SESSION_KEY); } catch { /* ignore */ }
  }, []);

  // ---- Computed values (P2-3: useMemo로 불필요한 배열 순회 방지) ----
  const computedStats = useMemo(() => {
    let selectedCount = 0;
    let totalSourcePrice = 0;
    let totalSellingPrice = 0;
    let validationReadyCount = 0;
    let validationErrorCount = 0;
    let validationWarningCount = 0;
    let registerableCount = 0;

    for (const p of products) {
      if (p.selected) {
        selectedCount++;
        totalSourcePrice += p.sourcePrice;
        totalSellingPrice += p.editedSellingPrice;
        if (p.editedCategoryCode && p.validationStatus !== 'error') registerableCount++;
      }
      if (p.validationStatus === 'ready') validationReadyCount++;
      else if (p.validationStatus === 'error') validationErrorCount++;
      else if (p.validationStatus === 'warning') validationWarningCount++;
    }

    return { selectedCount, totalSourcePrice, totalSellingPrice, validationReadyCount, validationErrorCount, validationWarningCount, registerableCount };
  }, [products]);
  const { selectedCount, totalSourcePrice, totalSellingPrice, validationReadyCount, validationErrorCount, validationWarningCount, registerableCount } = computedStats;
  const canRegister = preflightPhase === 'complete' && (preflightStats?.fail ?? 0) === 0;

  // 카나리 대상 자동 선정: 가장 많은 카테고리에 속한 상품 중 1개
  const canaryTargetUid = useMemo(() => {
    const eligible = products.filter(p =>
      p.selected && p.editedCategoryCode && p.validationStatus !== 'error' &&
      (imagePreuploadCache[p.uid]?.mainImageUrls?.length ?? 0) > 0
    );
    if (eligible.length === 0) return null;
    // 카테고리별 빈도 → 가장 흔한 카테고리의 대표 상품
    const catCount: Record<string, number> = {};
    for (const p of eligible) {
      catCount[p.editedCategoryCode] = (catCount[p.editedCategoryCode] || 0) + 1;
    }
    const topCat = Object.entries(catCount).sort((a, b) => b[1] - a[1])[0]?.[0];
    if (!topCat) return eligible[0].uid;
    // 해당 카테고리 중 confidence 높은 순
    const candidates = eligible.filter(p => p.editedCategoryCode === topCat);
    candidates.sort((a, b) => b.categoryConfidence - a.categoryConfidence);
    return candidates[0]?.uid ?? null;
  }, [products, imagePreuploadCache]);

  // ─── 제3자 이미지 관리 (localStorage 영구 저장) ─────────────

  /** 제3자 이미지 파일 선택 → CDN 업로드 → URL 영구 저장 */
  const handleUploadThirdPartyImages = useCallback(async () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.accept = 'image/*';
    input.onchange = async () => {
      if (!input.files || input.files.length === 0) return;
      const files = Array.from(input.files);
      const scannedFiles: ScannedImageFile[] = [];
      for (const file of files) {
        const objectUrl = URL.createObjectURL(file);
        // FileSystemFileHandle 없이 직접 File 객체를 wrapping
        scannedFiles.push({
          name: file.name,
          handle: { getFile: () => Promise.resolve(file) } as unknown as FileSystemFileHandle,
          objectUrl,
        });
      }
      try {
        const urls = await uploadScannedImages(scannedFiles, scannedFiles.length, preventionConfig.enabled ? preventionConfig.sellerBrand : undefined);
        const validUrls = urls.filter(Boolean);
        if (validUrls.length > 0) {
          const merged = [...savedThirdPartyUrls, ...validUrls];
          setSavedThirdPartyUrls(merged);
          localStorage.setItem('megaload_thirdPartyUrls', JSON.stringify(merged));
          console.info(`[제3자] ${validUrls.length}장 업로드 → 총 ${merged.length}장 저장`);
        }
      } catch (e) {
        console.error('[제3자] 업로드 실패:', e);
      }
    };
    input.click();
  }, [savedThirdPartyUrls]);

  /** 저장된 제3자 이미지 1장 삭제 */
  const handleRemoveThirdPartyUrl = useCallback((index: number) => {
    const updated = savedThirdPartyUrls.filter((_, i) => i !== index);
    setSavedThirdPartyUrls(updated);
    localStorage.setItem('megaload_thirdPartyUrls', JSON.stringify(updated));
  }, [savedThirdPartyUrls]);

  /** 저장된 제3자 이미지 전체 초기화 */
  const handleClearThirdPartyUrls = useCallback(() => {
    setSavedThirdPartyUrls([]);
    localStorage.removeItem('megaload_thirdPartyUrls');
  }, []);

  return {
    step, setStep,
    restoreCandidate, applyRestore, discardRestore,
    folderPaths, brackets,
    shippingPlaces, returnCenters,
    selectedOutbound, setSelectedOutbound,
    selectedReturn, setSelectedReturn,
    deliveryChargeType, setDeliveryChargeType,
    deliveryCharge, setDeliveryCharge,
    freeShipOverAmount, setFreeShipOverAmount,
    returnCharge, setReturnCharge,
    contactNumber, setContactNumber,
    generateAiContent, setGenerateAiContent,
    includeReviewImages, setIncludeReviewImages,
    useStockImages, setUseStockImages,
    noticeOverrides, setNoticeOverrides,
    categoryMetaCache,
    certPreviewLoading, runCertPreview,
    certWarningNotice, setCertWarningNotice,
    preventionConfig, setPreventionEnabled, setSellerBrand, setAutoBarcodeGeneration,
    loadingShipping, shippingError,
    scanning, scanError, browsingFolder, browseProgress, thirdPartyImages, savedThirdPartyUrls,
    products, setProducts,
    autoMatchingProgress, autoMatchError, autoMatchStats, categoryFailures,
    categorySearchTarget, setCategorySearchTarget,
    categoryKeyword, setCategoryKeyword,
    categoryResults, searchingCategory,
    validating, validationPhase,
    imagePreuploadProgress, imagePreuploadCache,
    dryRunResults,
    titleGenProgress, contentGenProgress, imageFilterProgress, stockImageProgress,
    // Preflight
    preflightPhase, preflightResults, preflightStats, preflightDurationMs, preflightErrorReason,
    // Canary
    canaryPhase, canaryResult, canaryTargetUid,
    registering, isPaused, batchProgress, startTime, accountBlocked,
    // 전파 대상 채널 선택 + 실시간 결과
    connectedChannels, fanoutChannels, toggleFanoutChannel, registeredProductIds,
    // Computed
    selectedCount, totalSourcePrice, totalSellingPrice,
    validationReadyCount, validationErrorCount, validationWarningCount, registerableCount,
    canRegister,
    // 자동저장 상태(UI 배지)
    draftSaveState, draftSavedAt,
    // Actions
    addFolderPath, removeFolderPath,
    recalcPrices,
    handleScan, handleBrowseFolder, startFromScannedResult,
    handleSearchCategory, selectCategory,
    handleDeepValidation, handlePrepareAll, prepareAllPhase, handlePreflight, handleCanary,
    toggleProduct, toggleAll, updateField,
    handleReorderImages, handleRemoveImage, handleToggleAutoExclude, getDetailImageUrls, handleSwapStockImage,
    handleTogglePromoteReview,
    // 로컬 GPU 워커 — 대표 썸네일 일괄 재생성
    handleBulkRegenerateThumbnails, thumbnailRegen,
    // 로컬 GPU LLM 재생성 (노출상품명/상세글/옵션/카테고리)
    regenerateLlm, llmRegen, llmCanUndo, undoLastLlmRegen,
    handlePrewarmProduct, handlePrewarmCancel,
    handleRegister, togglePause, handleReset, retryFailed, backToStep2, jumpToErrorGroup, retryAutoCategory,
    // 카테고리 정확도 개선
    fetchCategorySuggestions, lowConfidenceProducts, rematchLowConfidence, rematchingCategory,
    // 제3자 이미지 관리
    handleUploadThirdPartyImages, handleRemoveThirdPartyUrl, handleClearThirdPartyUrls,
    // 사용자 설정 서버 저장
    saveSettingsToServer, savingSettings, settingsSavedAt, settingsSaveError, serverPrefsLoaded,
  };
}
