import { NextRequest, NextResponse } from 'next/server';
import { createClient, createServiceClient } from '@/lib/supabase/server';
import { getAuthenticatedAdapter } from '@/lib/megaload/adapters/factory';
import { CoupangAdapter } from '@/lib/megaload/adapters/coupang.adapter';
import { ensureMegaloadUser } from '@/lib/megaload/ensure-user';
import { uploadLocalImagesParallel } from '@/lib/megaload/services/local-product-reader';
import type { DeliveryInfo, ReturnInfo, AttributeMeta, CertificationInfo, OptionVariant } from '@/lib/megaload/services/coupang-product-builder';
import type { NoticeCategoryMeta } from '@/lib/megaload/services/notice-field-filler';
import type { StoryBatchInput } from '@/lib/megaload/services/ai.service';
import { logSystemError, logSystemWarn } from '@/lib/utils/system-log';
// generateProductStoriesBatch 는 generateAiContent=true 일 때만 dynamic import — Gemini SDK 로드 비용 cold start 절감.
import { buildProductPayload } from '@/lib/megaload/services/preflight-builder';
import { planVariants, naverProductNoFromUrl } from '@/lib/megaload/services/source-variants';
import { buildOptionPreview, buildSourceHint, type SourceDetailRow } from '@/lib/megaload/services/option-preview';
import { normalizeCertifications, groundCertifications } from '@/lib/megaload/services/cert-normalizer';
import { enqueueAutoReplication, enqueueSelectedReplication } from '@/lib/megaload/services/replication-enqueue';
import type { Channel } from '@/lib/megaload/types';
import { checkBrandProtection } from '@/lib/megaload/services/brand-checker';
import { fetchEnrolledCoupangBrands, resolveCoupangBrandId, type CoupangBrand, type ResolvedBrand } from '@/lib/utils/coupang-api-client';
import { classifyError } from '@/lib/megaload/services/error-classifier';
import { logExtractionCorpus } from '@/lib/megaload/services/option-corpus-logger';
import type { DetailedError } from '@/components/megaload/bulk/types';
import type { PreventionConfig } from '@/lib/megaload/services/item-winner-prevention';
import { detectImageFormat, getImageDimensions } from '@/lib/megaload/services/image-processor';
import { sweepLiveProductIds, markGoneProducts } from '@/lib/megaload/services/coupang-liveness';
import { randomUUID } from 'crypto';

async function isEligibleLocalMainImage(filePath: string): Promise<boolean> {
  try {
    const sharp = (await import('sharp')).default;
    const meta = await sharp(filePath).metadata();
    return (meta.width ?? 0) >= 500 && (meta.height ?? 0) >= 500;
  } catch {
    return false;
  }
}

/** 중복 검사용 장부 한 줄 — productCode(=네이버 상품번호)와 쿠팡 채널상품번호를 함께 본다. */
interface LedgerProductRow {
  id: string;
  coupang_product_id: string | null;
  raw_data: Record<string, unknown> | null;
}

// Vercel 함수 한도 — 비용/안정 균형:
//   - 300s 였을 때 5/5 coupanglanding 3,340 GB-Hrs spike 발생 (메모리 점유 시간 5x).
//   - 90s 로 축소 + PARALLEL_REGISTER 20→10 → 1배치 처리량 절반이지만 메모리 점유 1/3.
//   - 50개 상품은 5배치(10개씩)로 자동 분할되어 1배치 ~60s 안에 끝남.
//   - 90s 한도 안에 못 끝나면 사용자에게 명시적 timeout 에러 → retry 가능.
export const maxDuration = 90;

/**
 * 비상품 이미지 감지 — 네이버/플랫폼 배너, 가이드, 로고 등 상품과 무관한 이미지 URL 필터
 * 파일명 또는 URL 경로에서 패턴 매칭
 */
const NON_PRODUCT_URL_PATTERNS = [
  // 네이버 플랫폼 CDN (상품 이미지가 아닌 UI/가이드 이미지)
  /shop-phinf\.pstatic\.net/i,
  /shopping\.pstatic\.net/i,
  /simg\.pstatic\.net/i,
  /ssl\.pstatic\.net.*(?:shopping|pay|store|smartstore)/i,
  // URL 경로의 비상품 키워드
  /\/(?:naver_?logo|n_?pay|smartstore|store_?banner|delivery_?guide|return_?guide|shopping_?guide|exchange_?guide|refund_?guide)/i,
  // 파일명의 비상품 키워드 (업로드 후 CDN URL에 원본 파일명이 남는 경우)
  /(?:^|[/_\-.])(banner|badge|icon|logo|watermark|stamp|footer|header|guide|naverpay|npay|smartstore|delivery_info|return_info|notice_ban)/i,
];

function isNonProductImage(url: string): boolean {
  return NON_PRODUCT_URL_PATTERNS.some(p => p.test(url));
}

/**
 * 서버사이드 이미지 규격 게이트 — 쿠팡 전송 전 최종 방어
 * 쿠팡: 최소 500×500, 최대 5000×5000, 최대 10MB
 * 500×500 미만은 제외하고, 최대 크기/용량 초과는 리사이징 후 재업로드한다.
 */
import { parseCoupangDetectedBrand, stripBrandFromPayload } from '@/lib/megaload/services/coupang-brand-rename';

async function ensureImageSpec(
  url: string,
  megaloadUserId: string,
  serviceClient: { storage: { from: (b: string) => { upload: (p: string, body: Buffer, opts?: Record<string, unknown>) => Promise<{ data: { path: string } | null; error: { message: string } | null }>; getPublicUrl: (p: string) => { data: { publicUrl: string } } } } },
): Promise<string> {
  if (!url || url.startsWith('preflight-placeholder://')) return url;

  // self-CDN skip — 우리 Supabase Storage 의 product-images 버킷에서 가져온 URL 은
  //   클라이언트가 이미 1000px / JPEG quality 0.75 로 압축한 안전 이미지 (500~1000px, < 1MB).
  //   쿠팡 규격 (500~5000px, 10MB 이하) 안에 100% 들어가므로 fetch + buffer + decode 자체가 낭비.
  //   배치당 3~5초 절감 (10건 배치 × ensureAllImageSpecs 병렬 fetch + jimp decode).
  //   외부 도메인 URL 은 그대로 검증 — 보안/규격 보장.
  if (url.includes('/storage/v1/object/public/product-images/')) return url;

  try {
    const res = await fetch(url);
    if (!res.ok) return '';
    const buffer = Buffer.from(await res.arrayBuffer());

    const format = detectImageFormat(buffer);
    const dims = getImageDimensions(buffer, format);

    const dimUnknown = dims.width === 0 || dims.height === 0;
    const needsUpscale = !dimUnknown && (dims.width < 500 || dims.height < 500);
    if (needsUpscale) {
      console.info(`[ensureImageSpec] 500×500 미만 대표이미지 제외: ${dims.width}×${dims.height}`);
      return '';
    }
    const needsDownscale = dims.width > 5000 || dims.height > 5000;
    const needsCompress = buffer.length > 10 * 1024 * 1024;

    if (!dimUnknown && !needsUpscale && !needsDownscale && !needsCompress) {
      return url; // 규격 내 — 원본 유지
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let Jimp: any;
    try {
      Jimp = (await import('jimp')).default || (await import('jimp'));
    } catch {
      console.warn('[ensureImageSpec] jimp 미설치 — 규격 미확인 대표이미지 제외');
      return '';
    }

    let image = await Jimp.read(buffer);
    const jW: number = image.getWidth?.() ?? image.bitmap?.width ?? 0;
    const jH: number = image.getHeight?.() ?? image.bitmap?.height ?? 0;
    const w = dims.width || jW;
    const h = dims.height || jH;
    if (w <= 0 || h <= 0) return '';

    if (w > 0 && h > 0 && (w < 500 || h < 500)) {
      console.info(`[ensureImageSpec] 500×500 미만 대표이미지 제외: ${w}×${h}`);
      return '';
    } else if (w > 5000 || h > 5000) {
      const scale = Math.min(4500 / w, 4500 / h);
      image = image.resize(Math.round(w * scale), Math.round(h * scale));
    }

    const MIME_JPEG = Jimp.MIME_JPEG || 'image/jpeg';
    let quality = 92;
    let outBuf = await image.quality(quality).getBufferAsync(MIME_JPEG);
    while (outBuf.length > 10 * 1024 * 1024 && quality > 40) {
      quality -= 10;
      outBuf = await image.quality(quality).getBufferAsync(MIME_JPEG);
    }

    // 리사이징된 이미지 재업로드
    const newBuffer = Buffer.from(outBuf);
    const storagePath = `megaload/${megaloadUserId}/resized/${randomUUID()}.jpg`;
    const bucket = serviceClient.storage.from('product-images');
    const { data, error } = await bucket.upload(storagePath, newBuffer, {
      contentType: 'image/jpeg',
      cacheControl: '31536000',
      upsert: false,
    });

    if (error || !data) {
      console.warn(`[ensureImageSpec] 재업로드 실패: ${error?.message} — 원본 반환`);
      return url;
    }

    const { data: pub } = bucket.getPublicUrl(storagePath);
    console.log(`[ensureImageSpec] 리사이징: ${w}×${h} → 규격 내 (${pub.publicUrl})`);
    return pub.publicUrl;
  } catch (err) {
    console.warn(`[ensureImageSpec] 실패 — 규격 미확인 대표이미지 제외:`, err instanceof Error ? err.message : err);
    return '';
  }
}

/**
 * 선택한 대표이미지가 전부 500×500 미만으로 빠졌을 때, 같은 상품의 다른 사진 중
 * 가로·세로 500px 이상인 것을 대표이미지로 자동 지정한다.
 * 상세페이지 통이미지처럼 길쭉한 것은 대표로 부적합하므로 가로:세로 2.5배 이내만 고른다.
 * self-CDN URL 도 원본 크기가 작을 수 있어 여기서는 항상 실제 크기를 확인한다.
 */
async function pickFallbackMainImages(
  candidates: string[],
  megaloadUserId: string,
  serviceClient: Parameters<typeof ensureImageSpec>[2],
  limit = 1,
): Promise<string[]> {
  const picked: string[] = [];
  const seen = new Set<string>();
  for (const url of candidates.slice(0, 30)) {
    if (picked.length >= limit) break;
    if (!url || seen.has(url) || url.startsWith('preflight-placeholder://')) continue;
    seen.add(url);
    try {
      const res = await fetch(url);
      if (!res.ok) continue;
      const buffer = Buffer.from(await res.arrayBuffer());
      const dims = getImageDimensions(buffer, detectImageFormat(buffer));
      if (dims.width < 500 || dims.height < 500) continue;
      if (Math.max(dims.width, dims.height) / Math.min(dims.width, dims.height) > 2.5) continue;
      const ok = await ensureImageSpec(url, megaloadUserId, serviceClient);
      if (ok) picked.push(ok);
    } catch {
      // 다음 후보로
    }
  }
  return picked;
}

/** mainImageUrls 전체를 병렬 검증+리사이징 */
async function ensureAllImageSpecs(
  urls: string[],
  megaloadUserId: string,
  serviceClient: Parameters<typeof ensureImageSpec>[2],
): Promise<string[]> {
  return Promise.all(urls.map(url => ensureImageSpec(url, megaloadUserId, serviceClient)));
}

interface BatchProduct {
  uid?: string;
  productCode: string;
  folderPath: string;
  name: string;
  sourceName?: string;  // 원본 상품명 (옵션 추출용)
  sourceUrl?: string;   // 원본 상품 URL (product_summary.txt에서 추출)
  brand: string;
  sellingPrice: number;
  sourcePrice: number;
  categoryCode: string;
  tags: string[];
  /** 검수 화면에서 확정한 검색어 태그(로컬 에이전트의 쿠팡 연관검색어 포함) — 1순위 후보. */
  searchTagsOverride?: string[];
  description: string;
  mainImages: string[];
  detailImages: string[];
  reviewImages: string[];
  infoImages: string[];
  noticeMeta: NoticeCategoryMeta[];
  attributeMeta: AttributeMeta[];
  preUploadedUrls?: {
    mainImageUrls: string[];
    detailImageUrls: string[];
    reviewImageUrls: string[];
    infoImageUrls: string[];
    descriptionImageUrls?: string[];  // 원본 상세 설명 이미지 — 맨 끝 "상품 상세정보" 섹션용
  };
  sourceDescription?: string;         // 원본(DOM) 상품설명 텍스트 — 맨 끝 "상품 상세정보" 섹션용
  aiDisplayName?: string;
  aiSellerName?: string;
  // 추가 필드 (선택)
  originalPrice?: number;         // 정가 (할인가 표시용)
  barcode?: string;               // 바코드
  certifications?: CertificationInfo[];  // KC인증 등 (이미 쿠팡 포맷)
  sourceCertifications?: unknown[];      // 소싱 추출 원본 인증({name,cert_number,…}) — 서버가 메타 grounding
  optionVariants?: OptionVariant[];      // 멀티옵션
  taxType?: 'TAX' | 'FREE' | 'ZERO';
  adultOnly?: 'EVERYONE' | 'ADULT_ONLY';
  categoryConfidence?: number;  // 카테고리 매칭 confidence (0~1)
  categoryPath?: string;        // 카테고리 경로 (예: "뷰티>스킨>크림>넥크림")
  // per-product 오버라이드 (상세패널에서 수정한 값)
  displayProductNameOverride?: string;
  manufacturerOverride?: string;
  itemNameOverride?: string;
  unitCountOverride?: number;
  stockOverride?: number;
  maxBuyPerPersonOverride?: number;
  shippingDaysOverride?: number;
  noticeValuesOverride?: Record<string, string>;
  attributeValuesOverride?: Record<string, string>;
  /** 사용자가 검수 화면에서 확정/수정한 구매옵션 값(옵션명→값). preflight 가 추출값 대신 이걸 쓴다. */
  buyOptionValuesOverride?: Record<string, string>;
  // 상세페이지 콘텐츠 오버라이드
  descriptionOverride?: string;
  storyParagraphsOverride?: string[];
  reviewTextsOverride?: string[];
  contentBlocksOverride?: import('@/lib/megaload/services/persuasion-engine').ContentBlock[];
  // OCR 추출 상품정보 스펙 (Layer 3)
  ocrSpecs?: Record<string, string>;
  // 이미지 타입 분류 (의미적 매칭용)
  detailImageTypes?: string[];
}

interface BatchRegisterBody {
  jobId: string;
  batchIndex: number;
  deliveryInfo: DeliveryInfo;
  returnInfo: ReturnInfo;
  stock?: number;
  generateAiContent?: boolean;
  includeReviewImages?: boolean;
  noticeOverrides?: Record<string, string>;
  preventionConfig?: PreventionConfig;
  products: BatchProduct[];
  thirdPartyImageUrls?: string[];
  /** 대량등록 시 사용자가 고른 전파 대상 채널. 있으면 자동전파(auto flag) 대신 이 목록으로 즉시 전파. */
  targetChannels?: Channel[];
}

interface ProductResult {
  uid?: string;
  productCode: string;
  name: string;
  success: boolean;
  skipped?: boolean;           // 중복 등 — 실패 아님(집계/로그 제외)
  channelProductId?: string;
  productId?: string;          // sh_products.id — 자동전파 inline hook 용
  error?: string;
  detailedError?: DetailedError;
  duration?: number;
  brandWarning?: string;
}

/**
 * POST — 배치 등록 처리 (5개씩 병렬)
 *
 * 개선사항:
 *  - 중복 등록 방지 (productCode + channel 체크)
 *  - 서버사이드 가격 검증
 *  - 브랜드 상표권 체크
 *  - DB 트랜잭션 보장 (쿠팡 성공 → DB 실패 시 보상)
 *  - Race condition 방지 (순차 카운트 업데이트)
 *  - 쿠팡 API retry
 *  - sh_product_images 저장
 *  - 부분 이미지 실패 허용
 */
/**
 * 등록 직전 구매옵션 확정(5.9). product 를 제자리에서 고친다(optionVariants / buyOptionValuesOverride).
 * 반환 error 가 있으면 그 상품은 등록하지 않는다.
 */
async function resolveRegistrationOptions(
  service: Awaited<ReturnType<typeof createServiceClient>>,
  product: BatchProduct,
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

export async function POST(req: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const serviceClient = await createServiceClient();
    let shUserId: string;
    try {
      shUserId = await ensureMegaloadUser(supabase, serviceClient, user.id);
    } catch (err) {
      return NextResponse.json({ error: err instanceof Error ? err.message : 'Megaload 계정이 없습니다.' }, { status: 404 });
    }

    const body = (await req.json()) as BatchRegisterBody;

    const {
      jobId,
      deliveryInfo,
      returnInfo,
      stock = 999,
      generateAiContent = false,
      includeReviewImages = true,
      noticeOverrides,
      preventionConfig,
      products,
    } = body;

    if (!jobId) return NextResponse.json({ error: 'jobId가 필요합니다.' }, { status: 400 });
    if (!products || products.length === 0) return NextResponse.json({ error: '상품이 없습니다.' }, { status: 400 });
    if (!deliveryInfo?.outboundShippingPlaceCode) return NextResponse.json({ error: '출고지가 필요합니다.' }, { status: 400 });
    if (!returnInfo?.returnCenterCode) return NextResponse.json({ error: '반품지가 필요합니다.' }, { status: 400 });
    const adapter = await getAuthenticatedAdapter(serviceClient, shUserId, 'coupang');
    const coupangAdapter = adapter as CoupangAdapter;
    const vendorId = coupangAdapter.getVendorId();

    // ---- 진입부 사전조회 4가지를 병렬로 (Promise.all) ----
    // 이전: wing → seller_brand → existing → ... 순차 await (각 50~200ms 누적)
    // 이후: 모두 동시에 발사 — 서버/DB 입장에선 동일한 4개 쿼리, 시간만 단축
    const productCodes = products.map((p) => p.productCode);

    const [
      wingUserResult,
      sellerBrandResult,
      existingProductsResult,
    ] = await Promise.all([
      // 1) Wing ID (vendorUserId) — 없을 수 있음 (PT 미가입자)
      supabase
        .from('pt_users')
        .select('coupang_seller_id')
        .eq('profile_id', user.id)
        .single()
        .then(
          (r) => r,
          (err) => {
            console.warn('[batch] pt_users 조회 실패 — wingUserId 없이 진행:', err instanceof Error ? err.message : err);
            return { data: null } as { data: Record<string, unknown> | null };
          },
        ),
      // 2) 셀러 브랜드 (preventionConfig 에서 우선)
      preventionConfig?.sellerBrand
        ? Promise.resolve({ data: { seller_brand: preventionConfig.sellerBrand } })
        : serviceClient
            .from('megaload_users')
            .select('seller_brand')
            .eq('id', shUserId)
            .single()
            .then(
              (r) => r,
              (err) => {
                console.warn('[batch] megaload_users.seller_brand 조회 실패:', err instanceof Error ? err.message : err);
                return { data: null } as { data: Record<string, unknown> | null };
              },
            ),
      // 3) 중복 등록 방지: 이미 등록된 productCode
      //    실패 시 dedup 불가 → 명시적으로 이 사실을 추적하기 위해 sentinel(undefined) 사용
      //    ★ 'deleted' 는 제외한다 — 지운 상품은 다시 올릴 수 있어야 한다. 아래에서
      //      쿠팡에 실제로 남아 있는지까지 확인해 'deleted' 를 그 자리에서 채운다.
      serviceClient
        .from('sh_products')
        .select('id, coupang_product_id, raw_data')
        .eq('megaload_user_id', shUserId)
        .neq('status', 'deleted')
        .in('raw_data->>productCode', productCodes)
        .then(
          (r) => r,
          (err) => {
            console.error('[batch] 중복 검사 쿼리 실패 — dedup 비활성화 위험:', err instanceof Error ? err.message : err);
            return { data: undefined } as { data: LedgerProductRow[] | undefined };
          },
        ),
    ]);

    const wingUserId = (wingUserResult.data as Record<string, unknown> | null)?.coupang_seller_id as string || '';
    const sellerBrand = (sellerBrandResult.data as Record<string, unknown> | null)?.seller_brand as string || '';
    const existingProducts = existingProductsResult.data as LedgerProductRow[] | null | undefined;
    if (existingProductsResult.data === undefined) {
      console.warn('[batch] 중복 검사 결과 unavailable — 이번 배치는 dedup skip 됨');
    }

    const codeOf = (p: LedgerProductRow) => (p.raw_data?.productCode as string | undefined) || '';
    const registeredCodes = new Set((existingProducts || []).map(codeOf).filter(Boolean));

    /**
     * ★ 지운 상품은 다시 올릴 수 있어야 한다.
     * -------------------------------------------------------------------------
     * 위 장부 조회는 "전에 올린 적이 있다"만 말해 준다. 셀러가 윙에서 지운 상품도 그대로
     * 남아 있어서, 예전에는 같은 상품을 다시 올리려 하면 영원히 '이미 등록된 상품'으로
     * 건너뛰었다(셀러 문의 2026-10-23: "삭제했던 상품 재업로드가 안 된다").
     *
     * 그래서 **충돌이 난 것만** 쿠팡에 실제로 남아 있는지 확인한다. 사라진 것은 그 자리에서
     * 'deleted' 로 적고 중복 목록에서 뺀다 — 셀러가 동기화를 따로 누를 필요는 없다.
     * 목록을 끝까지 받지 못했으면(키 문제·레이트리밋) 아무것도 지웠다고 하지 않는다.
     */
    if (registeredCodes.size > 0) {
      const colliding = (existingProducts || []).filter(
        (p) => registeredCodes.has(codeOf(p)) && p.coupang_product_id,
      );
      if (colliding.length > 0) {
        // 함수 한도(90s)를 지켜야 한다 — 예산 안에 목록을 못 보면 종전처럼 막는다.
        const sweep = await sweepLiveProductIds(coupangAdapter, { maxPages: 30, timeBudgetMs: 20_000 });
        if (sweep.complete) {
          const goneIds = new Set(
            await markGoneProducts(
              serviceClient,
              shUserId,
              sweep.ids,
              colliding.map((p) => ({ id: p.id, coupangProductId: p.coupang_product_id })),
            ),
          );
          if (goneIds.size > 0) {
            // 같은 productCode 로 살아있는 기록이 하나라도 남아 있으면 여전히 중복이다.
            const aliveCodes = new Set(
              (existingProducts || [])
                .filter((p) => !p.coupang_product_id || !goneIds.has(String(p.coupang_product_id)))
                .map(codeOf)
                .filter(Boolean),
            );
            let unblocked = 0;
            for (const code of [...registeredCodes]) {
              if (!aliveCodes.has(code)) { registeredCodes.delete(code); unblocked++; }
            }
            console.log(`[batch] 쿠팡에서 사라진 기록 ${goneIds.size}건 → 재등록 허용 ${unblocked}건`);
          }
        } else {
          console.warn(`[batch] 쿠팡 상품목록을 끝까지 보지 못해 삭제 확인 생략 — 중복은 그대로 막는다: ${sweep.error || ''}`);
        }
      }
    }

    // ---- 브랜드 자동해석 준비 ("상품별 실제 브랜드 자동매칭") ----
    //  enrolled("내 브랜드 목록") 1회 조회 → 상품별 감지 브랜드를 enrolled+UID검증으로 매칭.
    //  enrolled 0개거나 조회 실패면 enrolledBrands=[] → 전 상품 '자체' 폴백(회귀 0).
    const coupangCreds = coupangAdapter.getCredentials();
    let enrolledBrands: CoupangBrand[] = [];
    try {
      enrolledBrands = await fetchEnrolledCoupangBrands(coupangCreds);
      console.log(`[batch] 브랜드 자동해석: enrolled ${enrolledBrands.length}개 (${enrolledBrands.map(b => b.brandName).slice(0, 10).join(', ') || '없음'})`);
    } catch (e) {
      console.warn('[batch] enrolled 브랜드 조회 실패 — brandId 자동해석 생략, 전 상품 자체 폴백:', e instanceof Error ? e.message : e);
    }
    // 배치 내 동일 브랜드명 중복 해석 방지 캐시 (정규화 키 → 결과/null)
    const brandResolveCache = new Map<string, ResolvedBrand | null>();
    const brandUidMetaCache = new Map<string, boolean>();

    // 자체 브랜드 default — 위탁판매 정석: 셀러 자체 브랜드 1개를 전 상품 기본 brandId 로.
    //  seller_brand 가 enrolled 에 있으면 그 brandId 를 모든 상품 default 로 부착(상품별 실제
    //  브랜드가 잡히고 그것도 enrolled 면 그쪽이 우선). enrolled 미보유면 null → '자체' 폴백.
    let defaultBrand: ResolvedBrand | null = null;
    if (enrolledBrands.length > 0 && sellerBrand) {
      defaultBrand = await resolveCoupangBrandId(coupangCreds, sellerBrand, {
        enrolledCache: enrolledBrands,
        uidMetaCache: brandUidMetaCache,
      }).catch(() => null);
      if (defaultBrand) {
        console.log(`[batch] 자체 브랜드 default 적용: "${defaultBrand.brandName}" (${defaultBrand.brandId}) → 전 상품 기본 brandId`);
      } else {
        console.warn(`[batch] 자체 브랜드 "${sellerBrand}" 가 enrolled 에 없음 — WING 브랜드 관리에서 등록 필요(/megaload/brand-setup). 이번 배치는 '자체' 폴백.`);
      }
    }

    // ---- 카테고리 메타 일괄 prefetch (누락된 코드만 한 번에 조회) ----
    //   개선 (2026-05-13):
    //     - Notice 는 getNoticeCategoriesWithCacheBatch 로 Supabase 캐시를 in() 1쿼리로 일괄 조회.
    //       → 캐시 hit 시 라이브 API 0회, 캐시 미스만 코드별 fallback.
    //     - Attribute 는 캐시 미적용이므로 코드별 병렬 라이브 호출 유지.
    //     - Notice 와 Attribute 를 한 코드 안에서 sequential 처리하지 않고 분리 진행 (Promise.all).
    {
      const missingNoticeCodes = new Set<string>();
      const missingAttrCodes = new Set<string>();
      for (const p of products) {
        if (!p.noticeMeta || p.noticeMeta.length === 0) missingNoticeCodes.add(p.categoryCode);
        if (!p.attributeMeta || p.attributeMeta.length === 0) missingAttrCodes.add(p.categoryCode);
      }
      if (missingNoticeCodes.size > 0 || missingAttrCodes.size > 0) {
        const { getNoticeCategoriesWithCacheBatch } = await import('@/lib/megaload/services/notice-category-cache');
        const { getAttributesWithCacheBatch } = await import('@/lib/megaload/services/attribute-cache');
        const noticeMissingArr = [...missingNoticeCodes];
        const attrMissingArr = [...missingAttrCodes];

        // Notice: Supabase 캐시 우선 batch
        const noticePromise: Promise<Record<string, NoticeCategoryMeta[]>> =
          noticeMissingArr.length > 0
            ? getNoticeCategoriesWithCacheBatch(serviceClient, coupangAdapter, noticeMissingArr, { concurrency: 8, delayMs: 100 })
            : Promise.resolve({});

        // Attribute: Supabase 캐시 우선 batch (이전: 코드별 라이브만)
        const attrPromise: Promise<Record<string, AttributeMeta[]>> =
          attrMissingArr.length > 0
            ? (getAttributesWithCacheBatch(serviceClient, coupangAdapter, attrMissingArr, { concurrency: 8, delayMs: 100 }) as Promise<Record<string, AttributeMeta[]>>)
            : Promise.resolve({});

        const [noticeMap, attrMap] = await Promise.all([noticePromise, attrPromise]);
        const attrCache = new Map<string, AttributeMeta[]>(Object.entries(attrMap));

        // 상품에 채워넣기
        for (const p of products) {
          if ((!p.noticeMeta || p.noticeMeta.length === 0) && noticeMap[p.categoryCode]) {
            p.noticeMeta = noticeMap[p.categoryCode];
          }
          if ((!p.attributeMeta || p.attributeMeta.length === 0) && attrCache.has(p.categoryCode)) {
            p.attributeMeta = attrCache.get(p.categoryCode)!;
          }
        }
        const noticeHit = Object.keys(noticeMap).filter(c => noticeMap[c].length > 0).length;
        console.log(`[batch] 메타 prefetch: notice=${noticeHit}/${noticeMissingArr.length} (Supabase 캐시 batch), attr=${attrCache.size}/${attrMissingArr.length}`);
      }
    }

    // ---- AI 스토리 배치 생성 ----
    const batchAiStories = new Map<string, string>();
    if (generateAiContent) {
      try {
        const storyInputs: StoryBatchInput[] = products.map((p) => {
          // features 강화: tags + ocrSpecs + noticeValues + attributeValues에서 추출
          const enrichedFeatures = [...(p.tags || [])];
          if (p.ocrSpecs) {
            Object.entries(p.ocrSpecs).forEach(([k, v]) => {
              if (v && v !== '-' && v !== '해당없음') enrichedFeatures.push(`${k}: ${v}`);
            });
          }
          if (p.noticeValuesOverride) {
            Object.entries(p.noticeValuesOverride).forEach(([k, v]) => {
              if (v && v.length < 50 && v !== '-') enrichedFeatures.push(`${k}: ${v}`);
            });
          }
          if (p.attributeValuesOverride) {
            Object.entries(p.attributeValuesOverride).forEach(([k, v]) => {
              if (v && v !== '-') enrichedFeatures.push(`${k}: ${v}`);
            });
          }
          return {
            productName: p.aiDisplayName || p.name,
            category: p.categoryCode,
            features: enrichedFeatures.slice(0, 15),
            description: p.description,
            categoryPath: p.categoryPath,
          };
        });
        const { generateProductStoriesBatch } = await import('@/lib/megaload/services/ai.service');
        const stories = await generateProductStoriesBatch(storyInputs);
        for (let i = 0; i < products.length; i++) {
          const key = products[i].uid || products[i].productCode;
          if (stories[i]?.content) {
            batchAiStories.set(key, stories[i].content);
          }
        }
      } catch (err) {
        console.warn('[batch] AI 스토리 배치 생성 실패:', err instanceof Error ? err.message : err);
      }
    }

    // 인증 매칭 실패 수집 — 등록은 막지 않되 응답에 실어 검수에서 보이게 한다.
    // (NOT_REQUIRED 로 조용히 등록되면 나중에 눈으로 찾기 어렵다)
    const certWarnings: { productCode: string; detail: string; allFailed: boolean }[] = [];

    // ---- 단일 상품 등록 헬퍼 ----
    async function registerSingleProduct(product: BatchProduct, batchIndex?: number): Promise<ProductResult> {
      const productStart = Date.now();

      // 1. 중복 등록 체크
      if (registeredCodes.has(product.productCode)) {
        const error = `이미 등록된 상품입니다 (productCode: ${product.productCode})`;
        return {
          uid: product.uid, productCode: product.productCode, name: product.name,
          success: false, skipped: true, error, duration: 0,
          detailedError: { message: error, category: 'duplicate', step: '중복 검사', suggestion: '상품 관리에서 확인하거나 선택 해제 후 다시 등록하세요.' },
        };
      }

      // 2. 서버사이드 가격 검증
      if (!product.sellingPrice || product.sellingPrice < 100) {
        const error = `판매가가 유효하지 않습니다 (${product.sellingPrice}원). 최소 100원`;
        return {
          uid: product.uid, productCode: product.productCode, name: product.name,
          success: false, error, duration: 0,
          detailedError: { message: error, category: 'price', field: 'sellingPrice', step: '가격 검증', suggestion: '판매가를 확인해주세요. (100원 ~ 1억원)' },
        };
      }
      if (product.sellingPrice > 100_000_000) {
        const error = '판매가가 1억원을 초과합니다.';
        return {
          uid: product.uid, productCode: product.productCode, name: product.name,
          success: false, error, duration: 0,
          detailedError: { message: error, category: 'price', field: 'sellingPrice', step: '가격 검증', suggestion: '판매가를 확인해주세요. (100원 ~ 1억원)' },
        };
      }

      // 2-2. 카테고리 코드 유효성 검증
      const catNum = Number(product.categoryCode);
      if (!product.categoryCode || isNaN(catNum) || catNum <= 0) {
        const error = `카테고리 코드 유효하지 않음: "${product.categoryCode}"`;
        return {
          uid: product.uid, productCode: product.productCode, name: product.name,
          success: false, error, duration: 0,
          detailedError: { message: error, category: 'category', field: 'displayCategoryCode', step: '카테고리 검증', suggestion: 'Step 2에서 카테고리를 다시 선택해주세요.' },
        };
      }

      // 3. 브랜드 상표권 체크
      let brandWarning: string | undefined;
      const brandCheck = checkBrandProtection(product.name, product.description);
      if (brandCheck.result === 'blocked') {
        return {
          uid: product.uid, productCode: product.productCode, name: product.name,
          success: false, error: brandCheck.message, duration: 0,
          detailedError: { message: brandCheck.message, category: 'brand', field: 'brand', step: '브랜드 검사', suggestion: '브랜드 관련 상표권 문제입니다. 상품명과 브랜드를 확인해주세요.' },
        };
      }
      if (brandCheck.result === 'warning') {
        brandWarning = brandCheck.message;
      }

      // 3-2. 카테고리 confidence 검증
      //   매칭 임계값 6 (LOCAL_MATCH_THRESHOLD) 이후 confidence 0.3+ 보장.
      //   0.3 미만은 카테고리 코드 자체가 거의 추측이라 차단.
      //   0.3~0.5 는 brandWarning 으로 사용자에게 표시 후 진행 (수동 검토 권장).
      if (product.categoryConfidence !== undefined && product.categoryConfidence < 0.3) {
        const error = `카테고리 매칭 신뢰도 부족 (${Math.round(product.categoryConfidence * 100)}%). 수동으로 카테고리를 확인해주세요.`;
        return {
          uid: product.uid, productCode: product.productCode, name: product.name,
          success: false, error, duration: 0,
          detailedError: { message: error, category: 'category', field: 'categoryConfidence', step: '카테고리 검증', suggestion: '카테고리 매칭 신뢰도가 낮습니다. 수동으로 카테고리를 지정해주세요.' },
        };
      }
      if (product.categoryConfidence !== undefined && product.categoryConfidence < 0.5 && !brandWarning) {
        brandWarning = `카테고리 매칭 신뢰도 ${Math.round(product.categoryConfidence * 100)}% — 등록 후 카테고리 확인 권장`;
      }

      // 4. 이미지 처리 (부분 실패 허용)
      const preventionEnabled = preventionConfig?.enabled ?? false;
      let mainImageUrls: string[];
      let detailImageUrls: string[];
      let reviewImageUrls: string[];
      let infoImageUrls: string[];
      // 원본 상세 설명 이미지 — 본문 교차와 별개로 맨 끝 "상품 상세정보" 섹션에 노출(AllInOne 만 채움).
      let descriptionImageUrls: string[] = [];

      if (product.preUploadedUrls) {
        mainImageUrls = product.preUploadedUrls.mainImageUrls.filter(Boolean);
        detailImageUrls = product.preUploadedUrls.detailImageUrls.filter(Boolean);
        reviewImageUrls = includeReviewImages ? product.preUploadedUrls.reviewImageUrls.filter(Boolean) : [];
        infoImageUrls = product.preUploadedUrls.infoImageUrls.filter(Boolean);
        descriptionImageUrls = (product.preUploadedUrls.descriptionImageUrls || []).filter(Boolean);

        // 세션 복원 후 핸들 유실 시 preUploadedUrls에 detail/review가 빈 배열이지만
        // product.detailImages/reviewImages에 로컬 경로가 남아있을 수 있음 → 서버 업로드 폴백
        // detail/review 폴백 업로드는 서로 독립 → 병렬 실행(순차 await 제거). 동작·결과 동일.
        const needDetailFallback = detailImageUrls.length === 0 && (product.detailImages?.length ?? 0) > 0;
        const needReviewFallback = reviewImageUrls.length === 0 && includeReviewImages && (product.reviewImages?.length ?? 0) > 0;
        if (needDetailFallback) console.log(`[batch] ${product.productCode} detail 폴백: preUploaded=0, localPaths=${product.detailImages.length}`);
        if (needReviewFallback) console.log(`[batch] ${product.productCode} review 폴백: preUploaded=0, localPaths=${product.reviewImages.length}`);
        if (needDetailFallback || needReviewFallback) {
          const [detailFb, reviewFb] = await Promise.all([
            needDetailFallback ? uploadLocalImagesParallel(product.detailImages, shUserId, 20, true, sellerBrand || undefined) : Promise.resolve(null),
            needReviewFallback ? uploadLocalImagesParallel(product.reviewImages, shUserId, 20, true, sellerBrand || undefined) : Promise.resolve(null),
          ]);
          if (detailFb) detailImageUrls = detailFb.filter(Boolean);
          if (reviewFb) reviewImageUrls = reviewFb.filter(Boolean);
        }
      } else {
        const reviewPaths = includeReviewImages ? product.reviewImages : [];
        const eligibleMainPaths = (await Promise.all(product.mainImages.map(async filePath =>
          await isEligibleLocalMainImage(filePath) ? filePath : null))).filter((filePath): filePath is string => filePath !== null);
        if (eligibleMainPaths.length !== product.mainImages.length) {
          console.info(`[batch] ${product.productCode}: 500×500 미만/판독 불가 대표이미지 ${product.mainImages.length - eligibleMainPaths.length}장 제외`);
        }
        const allPaths = [...eligibleMainPaths, ...product.detailImages, ...reviewPaths, ...product.infoImages];

        const allUrls = await uploadLocalImagesParallel(allPaths, shUserId, 20, true, sellerBrand || undefined);

        let offset = 0;
        mainImageUrls = allUrls.slice(offset, offset + eligibleMainPaths.length).filter(Boolean);
        offset += eligibleMainPaths.length;
        detailImageUrls = allUrls.slice(offset, offset + product.detailImages.length).filter(Boolean);
        offset += product.detailImages.length;
        reviewImageUrls = allUrls.slice(offset, offset + reviewPaths.length).filter(Boolean);
        offset += reviewPaths.length;
        infoImageUrls = allUrls.slice(offset, offset + product.infoImages.length).filter(Boolean);
      }

      // 기타이미지(info) 네이버/플랫폼 비상품 이미지 필터 — 상품과 무관한 배너/가이드/로고 제거
      const prevInfoCount = infoImageUrls.length;
      infoImageUrls = infoImageUrls.filter(url => !isNonProductImage(url));
      if (prevInfoCount !== infoImageUrls.length) {
        console.log(`[batch] ${product.productCode} 기타이미지 필터: ${prevInfoCount} → ${infoImageUrls.length} (${prevInfoCount - infoImageUrls.length}건 제거)`);
      }

      // 서버사이드 이미지 규격 게이트 — 쿠팡 전송 전 최종 방어 (모든 경로 100% 커버)
      mainImageUrls = await ensureAllImageSpecs(mainImageUrls, shUserId, serviceClient);
      mainImageUrls = mainImageUrls.filter(Boolean);

      // 선택한 대표이미지가 전부 500×500 미만이면 다른 사진(리뷰→상세→기타) 중 규격에 맞는 것으로 자동 대체
      if (mainImageUrls.length === 0) {
        const fallback = await pickFallbackMainImages(
          [...reviewImageUrls, ...detailImageUrls, ...infoImageUrls, ...descriptionImageUrls],
          shUserId, serviceClient,
        );
        if (fallback.length > 0) {
          console.info(`[batch] ${product.productCode}: 대표이미지 전부 500px 미만 → 다른 사진으로 자동 지정 (${fallback.length}장)`);
          mainImageUrls = fallback;
          brandWarning = brandWarning ?? '선택한 대표이미지가 500px 미만이라 다른 사진으로 자동 지정했습니다 — 등록 후 대표이미지 확인 권장';
        }
      }

      console.log(`[batch] ${product.productCode} 이미지 URL: main=${mainImageUrls.length}, detail=${detailImageUrls.length}, review=${reviewImageUrls.length}, info=${infoImageUrls.length}, preUploaded=${!!product.preUploadedUrls}`);

      // 대표이미지 최소 1장 필요
      if (mainImageUrls.length === 0) {
        const error = '등록 가능한 대표이미지가 없습니다 — 가로·세로 각각 500px 이상인 사진이 최소 1장 필요합니다.';
        return {
          uid: product.uid, productCode: product.productCode, name: product.name,
          success: false, error, duration: Date.now() - productStart,
          detailedError: { message: error, category: 'image', field: 'images', step: '이미지 업로드', suggestion: '선택한 사진과 상세·리뷰 사진 모두 500px 미만입니다. 가로·세로 500px 이상인 사진을 폴더에 추가해주세요.' },
        };
      }

      // 5. AI 스토리 (사용자 편집 값 우선)
      let aiStoryParagraphs: string[] = [];
      let aiReviewTexts: string[] = [];
      let aiStoryHtml = '';

      const hasUserStory = Array.isArray(product.storyParagraphsOverride) && product.storyParagraphsOverride.length > 0;
      const hasUserReview = Array.isArray(product.reviewTextsOverride) && product.reviewTextsOverride.length > 0;

      if (!hasUserStory || !hasUserReview) {
        const aiStoryRaw = (batchAiStories.get(product.uid || product.productCode) || '').trim();
        // 빈 문자열은 JSON.parse가 throw → 폴백으로 모두 빈 값. 비어있지 않은 경우만 파싱 시도.
        if (aiStoryRaw) {
          try {
            const parsed = JSON.parse(aiStoryRaw);
            if (!hasUserStory) aiStoryParagraphs = Array.isArray(parsed.paragraphs) ? parsed.paragraphs : [];
            if (!hasUserReview) aiReviewTexts = Array.isArray(parsed.reviewTexts) ? parsed.reviewTexts : [];
          } catch {
            // JSON 형태가 아니면 문자열 자체를 HTML 본문으로 취급 (레거시 응답 대비)
            if (!hasUserStory) aiStoryHtml = aiStoryRaw;
          }
        }
      }

      // 5.5/5.6 noticeMeta·attributeMeta 재조회 (둘 다 비어있을 때) — 서로 독립이므로 병렬 실행.
      // 별개 캐시 테이블/API 호출이라 동시 실행 안전(init-job 도 Promise.all 로 동일 패턴). 결과 동일.
      const metaRefetch: Promise<void>[] = [];
      if (!product.noticeMeta || product.noticeMeta.length === 0) {
        metaRefetch.push((async () => {
          try {
            console.log(`[batch] noticeMeta 비어있음 → 캐시+재조회: category=${product.categoryCode}`);
            const { getNoticeCategoryWithCache } = await import('@/lib/megaload/services/notice-category-cache');
            const fresh = await getNoticeCategoryWithCache(serviceClient, coupangAdapter, product.categoryCode);
            if (fresh.length > 0) {
              product.noticeMeta = fresh;
              console.log(`[batch] noticeMeta 재조회 성공: ${fresh[0].noticeCategoryName} (${fresh[0].fields.length}개 필드)`);
            }
          } catch (e) {
            console.warn(`[batch] noticeMeta 재조회 실패:`, e);
          }
        })());
      }
      // (init-job에서 getCategoryAttributes 실패 시 빈 배열 → 구매옵션 미전송 → API 에러)
      if (!product.attributeMeta || product.attributeMeta.length === 0) {
        metaRefetch.push((async () => {
          try {
            console.log(`[batch] attributeMeta 비어있음 → 재조회: category=${product.categoryCode}`);
            const { getAttributesWithCache } = await import('@/lib/megaload/services/attribute-cache');
            const items = await getAttributesWithCache(serviceClient, coupangAdapter, product.categoryCode);
            if (items.length > 0) {
              product.attributeMeta = items as AttributeMeta[];
              const exposedCount = items.filter(a => a.exposed === 'EXPOSED').length;
              console.log(`[batch] attributeMeta 재조회 성공: ${items.length}개 속성 (EXPOSED=${exposedCount})`);
            } else {
              console.warn(`[batch] attributeMeta 재조회했으나 비어있음 → 구매옵션 없는 카테고리이거나 API 오류`);
            }
          } catch (e) {
            console.warn(`[batch] attributeMeta 재조회 실패:`, e instanceof Error ? e.message : e);
          }
        })());
      }
      if (metaRefetch.length > 0) await Promise.all(metaRefetch);

      // 5.7 브랜드 자동해석 — 기본값=자체 브랜드 default, 상품의 실제 감지 브랜드가
      //     enrolled+UID검증을 통과하면 그쪽 우선. 둘 다 없으면 undefined → 빌더 '자체' 폴백.
      let resolvedBrandId: string | undefined = defaultBrand?.brandId;
      let resolvedBrandName: string | undefined = defaultBrand?.brandName;
      if (enrolledBrands.length > 0) {
        const detectedBrand = (product.brand || '').trim();
        // 자체 브랜드명과 동일하면 default 그대로 사용(중복 해석 스킵)
        const isSameAsSeller = detectedBrand.toLowerCase().replace(/\s+/g, '')
          === (sellerBrand || '').toLowerCase().replace(/\s+/g, '');
        if (detectedBrand && !isSameAsSeller) {
          const key = detectedBrand.toLowerCase().replace(/\s+/g, '');
          let res = brandResolveCache.get(key);
          if (res === undefined) {
            res = await resolveCoupangBrandId(coupangCreds, detectedBrand, {
              enrolledCache: enrolledBrands,
              hasBarcode: !!product.barcode,
              uidMetaCache: brandUidMetaCache,
            }).catch((e) => {
              console.warn(`[batch] 브랜드 해석 실패(${detectedBrand}):`, e instanceof Error ? e.message : e);
              return null;
            });
            brandResolveCache.set(key, res);
          }
          if (res) {
            resolvedBrandId = res.brandId;
            resolvedBrandName = res.brandName;
          }
        }
      }

      // 5.8 인증(KC 등) grounding — 카테고리 메타가 "요구하는 인증 타입"에 소싱 인증번호를 붙인다.
      //   타입을 지어내지 않는다(잘못된 타입은 등록 거부). 인증데이터 있는 상품만 메타 조회(호출 절약).
      try {
        const normalizedCerts = normalizeCertifications(product.sourceCertifications ?? product.certifications);
        if (normalizedCerts.length > 0) {
          const { items: offeredCerts } = await coupangAdapter.getCategoryCertifications(product.categoryCode);
          const { certs, missing, actionable, unsupported, grounded } = groundCertifications(normalizedCerts, offeredCerts);
          if (certs.length > 0) {
            product.certifications = certs;
            // 체크박스형(번호칸 없음)은 번호가 아니라 '체크'로 들어간 것이므로 로그도 구분한다.
            console.log(`[batch] 인증 grounding: ${grounded.map((g) => (g.checkboxOnly ? `${g.certificationType}=체크(번호칸없음)` : `${g.certificationType}=${g.code}`)).join(', ')}`);
          }
          // 쿠팡에 대응 항목이 없는 인증(HACCP·할랄 등)은 사용자가 조치할 수 없다 →
          // 사용자 경고로 올리지 않고 로그로만 남긴다(매번 뜨는 못 고치는 경고 방지).
          if (unsupported.length > 0) {
            console.log(`[batch] 쿠팡 미제공 인증 ${unsupported.length}건 (조치 불가, 경고 아님): ${unsupported.join(' / ')}`);
          }
          // 조치 가능한 누락만 경고 — 전부 실패면 NOT_REQUIRED 로 등록되고 나중에 찾기 어렵다.
          if (actionable.length > 0) {
            const detail = `카테고리(${product.categoryCode}) 인증 매칭 실패 ${actionable.length}건: ${actionable.join(' / ')}`;
            console.warn(`[batch] ${detail}${missing ? ' — 전부 실패, NOT_REQUIRED 로 등록됨' : ''}`);
            certWarnings.push({ productCode: product.productCode, detail, allFailed: missing });
          }
        }
      } catch (e) {
        const detail = `인증 grounding 오류: ${e instanceof Error ? e.message : String(e)}`;
        console.warn(`[batch] ${detail} (NOT_REQUIRED 유지)`);
        certWarnings.push({ productCode: product.productCode, detail, allFailed: true });
      }

      // 5.9 구매옵션 확정 — 모든 등록 경로(수동등록·올인원) 공통. ⚠️ 정확성 최우선: 틀린 중량·개수는 오주문이다.
      //   ① 네이버 원본에 옵션이 여러 개면 옵션마다 자기 중량·개수·가격으로 **옵션별 아이템** 등록
      //   ② 단일이면 상품명 → 원본 기본옵션명/고시(하나로 확정될 때만) 순으로 채운다
      //   ③ 그래도 필수옵션을 못 정하면 **등록하지 않는다** — 예전엔 1g·1ml 같은 억지 기본값이 그대로 나갔다.
      {
        const optionGate = await resolveRegistrationOptions(serviceClient, product);
        if (optionGate.error) {
          return {
            uid: product.uid, productCode: product.productCode, name: product.name,
            success: false, error: optionGate.error, duration: Date.now() - productStart, brandWarning,
            detailedError: {
              message: optionGate.error, category: 'attribute', step: '구매옵션 확정',
              suggestion: '원본에서 중량·개수를 하나로 확정할 수 없었습니다. 검수 화면의 옵션칸에 실제 값을 입력한 뒤 다시 등록하세요.',
            },
          };
        }
        if (optionGate.note) brandWarning = brandWarning ? `${brandWarning} · ${optionGate.note}` : optionGate.note;
      }

      // 6~9. 공유 빌더로 페이로드 빌드 (옵션 추출, 고시정보, 아이템위너 방지 포함)
      const { payload, extractedOptions } = await buildProductPayload({
        product,
        vendorId,
        deliveryInfo,
        returnInfo,
        stock,
        noticeOverrides,
        preventionConfig,
        shUserId,
        mainImageUrls,
        detailImageUrls,
        reviewImageUrls,
        infoImageUrls,
        descriptionImageUrls,
        originDescription: product.sourceDescription,
        aiStoryHtml,
        aiStoryParagraphs,
        aiReviewTexts,
        contentBlocks: product.contentBlocksOverride,
        detailImageTypes: product.detailImageTypes,
        thirdPartyImageUrls: body.thirdPartyImageUrls,
        productIndexInBatch: batchIndex,
        totalProductsInBatch: products.length,
        vendorUserId: wingUserId || undefined,
        sellerBrand,
        resolvedBrandId,
        resolvedBrandName,
      });

      // 10. 쿠팡 API 호출 (고시정보 에러 시 notices 제거 후 자동 재시도)
      // ⚠️ 멱등 재시도: timeout/5xx 는 쿠팡이 "이미 생성했는데 응답만 느린" 경우가 있어
      //   blind 재호출 시 쿠팡에 중복 리스팅이 생길 수 있다. 재시도 전 외부SKU 로 존재확인 →
      //   이미 있으면 그 sellerProductId 를 성공으로 반환(중복생성 차단 + 느린-성공을 성공으로).
      const externalSku = (() => {
        const items = (payload.sellerProductItemList || payload.items) as Record<string, unknown>[] | undefined;
        return (items?.[0]?.externalVendorSku as string) || '';
      })();
      const idempotentCreate = async (): Promise<{ channelProductId: string }> => {
        const RETRYABLE = /timeout|응답\s*지연|econnreset|socket hang up|\b(?:429|502|503)\b/i;
        let lastErr: unknown;
        for (let attempt = 0; attempt <= 2; attempt++) {
          try {
            return await coupangAdapter.createProduct(payload);
          } catch (err) {
            lastErr = err;
            const msg = err instanceof Error ? err.message : String(err);
            if (!RETRYABLE.test(msg) || attempt === 2) throw err;
            if (externalSku) {
              const existingId = await coupangAdapter.findByExternalSku(externalSku);
              if (existingId) return { channelProductId: existingId };
            }
            await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
          }
        }
        throw lastErr;
      };

      let result: { channelProductId: string };
      try {
        result = await idempotentCreate();
      } catch (apiErr) {
        const errMsg = apiErr instanceof Error ? apiErr.message : '쿠팡 API 등록 실패';
        const detectedBrandName = parseCoupangDetectedBrand(errMsg);
        const isNoticeError = /고시정보|notices|subschemas?\s*matched/i.test(errMsg);

        if (isNoticeError) {
          // 진단 정보
          const diagItems = payload.items as Record<string, unknown>[] | undefined;
          const diagFirst = diagItems?.[0] || {};
          const diagNotices = diagFirst.notices;
          const metaNames = (product.noticeMeta as { noticeCategoryName: string }[] | undefined)?.map(n => n.noticeCategoryName).join(',') || 'empty';
          const diagInfo = `[v13-diag] notices=${JSON.stringify(diagNotices ?? null).slice(0, 300)} meta=[${metaNames}] category=${product.categoryCode}`;
          console.log(`[batch] 고시정보 에러 → noticeMeta 재조회 시도: ${diagInfo}`);

          // noticeMeta 재조회 후 notices를 올바르게 채워 재시도
          try {
            const { getNoticeCategoryWithCache } = await import('@/lib/megaload/services/notice-category-cache');
            // forceRefresh: stale is_empty 캐시 우회하고 라이브 재조회 (재시도가 같은 빈값 반복하던 문제)
            const freshMeta = await getNoticeCategoryWithCache(serviceClient, coupangAdapter, product.categoryCode, { forceRefresh: true });
            if (freshMeta.length > 0 && diagItems) {
              // fillNoticeFields 호출하여 올바른 notices 생성
              const { fillNoticeFields } = await import('@/lib/megaload/services/notice-field-filler');
              const filledNotices = fillNoticeFields(
                freshMeta,
                { name: product.name, brand: product.brand, tags: product.tags || [], description: product.description || '' },
                undefined,
                undefined,
                undefined,
                product.categoryPath || product.name,
              );
              // flattenNotices: FilledNoticeCategory[] → flat array
              const flatNotices = filledNotices.flatMap(nc =>
                nc.noticeCategoryDetailName.map(d => ({
                  noticeCategoryName: nc.noticeCategoryName,
                  noticeCategoryDetailName: d.noticeCategoryDetailName,
                  content: d.content,
                }))
              );
              for (const item of diagItems) {
                item.notices = flatNotices;
              }
              console.log(`[batch] notices 재구성 완료: ${freshMeta[0].noticeCategoryName} (${flatNotices.length}개 필드)`);
            }
            result = await idempotentCreate();
          } catch (retryErr) {
            const retryMsg = retryErr instanceof Error ? retryErr.message : '쿠팡 API 등록 실패 (재시도)';
            return {
              uid: product.uid, productCode: product.productCode, name: product.name,
              success: false, error: `${diagInfo} | retry: ${retryMsg}`, duration: Date.now() - productStart, brandWarning,
              detailedError: classifyError(retryMsg, 'API 등록', retryMsg),
            };
          }
        } else if (detectedBrandName && stripBrandFromPayload(payload as Record<string, unknown>, detectedBrandName)) {
          // 쿠팡이 '브랜드 X 감지'로 거절 — 셀러 WING 에 없는 브랜드명이 노출상품명에 들어간 경우.
          // 쿠팡 안내대로 노출상품명에서 그 이름만 빼고 1회 재시도(brandId 는 권한이 없어 붙이지 않는다).
          console.warn(`[batch] 브랜드 감지 거절 → 노출상품명에서 '${detectedBrandName}' 제거 후 1회 재시도`);
          try {
            result = await idempotentCreate();
          } catch (retryErr) {
            const retryMsg = retryErr instanceof Error ? retryErr.message : '쿠팡 API 등록 실패 (브랜드 제거 재시도)';
            return {
              uid: product.uid, productCode: product.productCode, name: product.name,
              success: false, error: `[v5] ${retryMsg} (노출상품명에서 '${detectedBrandName}' 제거 후 재시도함)`, duration: Date.now() - productStart, brandWarning,
              detailedError: classifyError(retryMsg, 'API 등록', retryMsg),
            };
          }
        } else {
          return {
            uid: product.uid, productCode: product.productCode, name: product.name,
            success: false, error: `[v5] ${errMsg}`, duration: Date.now() - productStart, brandWarning,
            detailedError: classifyError(errMsg, 'API 등록', errMsg),
          };
        }
      }

      // 10.4. corpus 로깅 — 실 등록 데이터를 회귀 검증 corpus에 적재
      // self-graded 한계 해결: 합성 패턴 GT 대신 실 사용자 등록 데이터로 검증
      logExtractionCorpus({
        productName: product.sourceName || product.name,
        categoryCode: product.categoryCode,
        categoryPath: product.categoryPath,
        extracted: extractedOptions.buyOptions,
        channelProductId: result.channelProductId,
        displayName: product.aiDisplayName || product.name,
      });

      // 10.5. 승인 요청 (임시저장 → 판매승인)
      try {
        const approval = await coupangAdapter.approveProduct(result.channelProductId);
        if (!approval.success) {
          console.warn(`[batch] 승인요청 실패 (${result.channelProductId}): ${approval.message} — 수동 승인 필요`);
        }
      } catch (e) {
        console.warn(`[batch] 승인요청 에러 (${result.channelProductId}):`, e instanceof Error ? e.message : e);
      }

      // 11. DB 저장 (트랜잭션 보장 — 실패 시 쿠팡 상품 정보를 orphan 테이블에 기록)
      // 안전 최적화:
      //   - source_url 을 초기 INSERT 에 포함 (이전: 별도 UPDATE 1회 추가 호출)
      //   - sh_products INSERT 후 channels/options/images/stock_monitor 4개를 Promise.all 병렬
      //     (모두 savedId 의존이지만 서로 독립 — 동일한 DB 쓰기, 단지 순차 대기 제거)
      let savedId: string | null = null;
      try {
        // sh_products INSERT — error 도 명시적으로 검사 (이전엔 silent 처리되어 진단 불가)
        const insertRes = await serviceClient
          .from('sh_products')
          .insert({
            megaload_user_id: shUserId,
            coupang_product_id: result.channelProductId,
            product_name: product.name,
            display_name: product.aiDisplayName || product.name,
            brand: product.brand || '',
            status: 'active',
            source_url: product.sourceUrl || null,  // ← 별도 UPDATE 제거, 초기 INSERT에 포함
            raw_data: {
              sourceFolder: product.folderPath, sourcePrice: product.sourcePrice, productCode: product.productCode,
              sourceUrl: product.sourceUrl || undefined,
              categoryCode: product.categoryCode,
              mainImageUrls, detailImageUrls, reviewImageUrls, infoImageUrls,
              aiStoryHtml: aiStoryHtml || undefined,
            },
          })
          .select('id')
          .single();

        if (insertRes.error) {
          throw new Error(`sh_products INSERT 실패: ${insertRes.error.message}${insertRes.error.code ? ` (code=${insertRes.error.code})` : ''}`);
        }
        savedId = (insertRes.data as Record<string, unknown>)?.id as string;
        if (!savedId) {
          throw new Error('sh_products INSERT 후 id 미반환 — RLS/권한 문제 가능');
        }

        {
          // 채널 / 옵션 / 이미지 / 품절 모니터 4개 INSERT 를 병렬 실행
          // (각 작업이 서로 독립, 모두 savedId 만 공유)
          const imageInserts: { product_id: string; image_url: string; cdn_url: string; image_type: string; sort_order: number }[] = [];
          mainImageUrls.forEach((url, i) => imageInserts.push({ product_id: savedId!, image_url: url, cdn_url: url, image_type: 'main', sort_order: i }));
          detailImageUrls.forEach((url, i) => imageInserts.push({ product_id: savedId!, image_url: url, cdn_url: url, image_type: 'detail', sort_order: i }));
          reviewImageUrls.forEach((url, i) => imageInserts.push({ product_id: savedId!, image_url: url, cdn_url: url, image_type: 'review', sort_order: i }));
          infoImageUrls.forEach((url, i) => imageInserts.push({ product_id: savedId!, image_url: url, cdn_url: url, image_type: 'info', sort_order: i }));

          // Supabase 빌더는 thenable이며 reject 안 함 — { error } 필드를 명시적으로 검사해야 함.
          //   기존 await Promise.all(...) 은 모든 DB 실패를 silent 처리하여 채널 매핑 / 이미지 / 옵션 누락 발생.
          //   여기선 결과를 라벨링하여 실패 시 명시적 throw → 외부 catch 가 보상 로직(orphan 기록)으로 처리하게 함.
          interface LabeledWrite { label: string; thenable: PromiseLike<{ error: { message?: string } | null }> }
          // ★ schema 정합성 — migration_megaload_foundation.sql 기준 sh_product_options/channels 에는
          //   megaload_user_id 컬럼이 없고 sh_product_options 에는 stock 컬럼이 없다.
          //   user 격리는 sh_products.megaload_user_id (FK 조인) 으로 보장되며 RLS 도 그쪽에서 처리.
          //   stock 은 raw_data JSONB 에 저장.
          const dbWrites: LabeledWrite[] = [
            {
              label: 'sh_product_channels',
              thenable: serviceClient.from('sh_product_channels').insert({
                product_id: savedId, channel: 'coupang',
                channel_product_id: result.channelProductId, status: 'active', last_synced_at: new Date().toISOString(),
              }) as PromiseLike<{ error: { message?: string } | null }>,
            },
            {
              label: 'sh_product_options',
              thenable: serviceClient.from('sh_product_options').insert(
                ((product.optionVariants && product.optionVariants.length > 0)
                  ? product.optionVariants.map((v, i) => ({
                      product_id: savedId,
                      option_name: v.optionName || `옵션${i + 1}`,
                      sku: v.sku || `${product.productCode}-${i + 1}`,
                      sale_price: typeof v.salePrice === 'number' ? v.salePrice : product.sellingPrice,
                      cost_price: product.sourcePrice,
                      raw_data: { stock: typeof v.stock === 'number' ? v.stock : stock },
                    }))
                  : [{
                      product_id: savedId, option_name: '기본',
                      sku: product.productCode, sale_price: product.sellingPrice,
                      cost_price: product.sourcePrice,
                      raw_data: { stock },
                    }]
                ),
              ) as PromiseLike<{ error: { message?: string } | null }>,
            },
          ];
          if (imageInserts.length > 0) {
            dbWrites.push({
              label: 'sh_product_images',
              thenable: serviceClient.from('sh_product_images').insert(imageInserts) as PromiseLike<{ error: { message?: string } | null }>,
            });
          }
          if (product.sourceUrl) {
            const registeredOptionName = product.sourceName || null;
            dbWrites.push({
              label: 'sh_stock_monitors',
              thenable: serviceClient.from('sh_stock_monitors').upsert({
                megaload_user_id: shUserId,
                product_id: savedId,
                coupang_product_id: result.channelProductId,
                source_url: product.sourceUrl,
                source_status: 'in_stock',
                coupang_status: 'active',
                is_active: true,
                registered_option_name: registeredOptionName,
              }, { onConflict: 'megaload_user_id,product_id' }) as PromiseLike<{ error: { message?: string } | null }>,
            });
          }
          const writeResults = await Promise.all(dbWrites.map(w => w.thenable.then(r => ({ label: w.label, error: r?.error }))));
          const failures = writeResults.filter(r => r.error).map(r => `${r.label}: ${r.error?.message || 'unknown'}`);
          if (failures.length > 0) {
            // sh_product_channels / sh_product_options 누락은 후속 흐름(복제, 정산)을 깨뜨리므로 예외로 승격
            throw new Error(`DB 부분 실패: ${failures.join(' | ')}`);
          }
        }
      } catch (dbErr) {
        // DB 실패 시 보상 로직: 고아 상품 정보를 sh_sync_jobs.result에 기록
        console.error(`[batch] DB 저장 실패 — 쿠팡 상품 ID ${result.channelProductId} 고아 발생:`, dbErr);
        void logSystemError({ source: 'megaload/products/bulk-register/batch', error: dbErr }).catch(() => {});
        try {
          await serviceClient.from('sh_sync_jobs').update({
            result: {
              orphanProducts: [{
                channelProductId: result.channelProductId,
                productCode: product.productCode,
                name: product.name,
                error: dbErr instanceof Error ? dbErr.message : 'DB 저장 실패',
              }],
            },
          }).eq('id', jobId);
        } catch {
          // 보상 로직도 실패하면 최소한 로그 남김
        }

        // 실제 사유를 사용자 노출 에러에 포함 — 진단 가능 + 운영자가 즉시 원인 파악
        const realReason = dbErr instanceof Error ? dbErr.message : String(dbErr);
        const dbError = `쿠팡 등록 성공(${result.channelProductId})이나 DB 저장 실패: ${realReason}`;
        return {
          uid: product.uid, productCode: product.productCode, name: product.name,
          success: false, channelProductId: result.channelProductId,
          error: dbError, duration: Date.now() - productStart, brandWarning,
          detailedError: {
            message: dbError,
            category: 'unknown' as const,
            step: 'DB 저장',
            suggestion: `쿠팡에는 등록됐으나(상품ID: ${result.channelProductId}) 우리 DB 동기화 실패. 실패 원인: ${realReason}. 같은 상품을 재시도하면 쿠팡 측 중복 등록되므로 관리자에게 상품ID 전달 후 수동 동기화 요청.`,
          },
        };
      }

      return {
        uid: product.uid, productCode: product.productCode, name: product.name,
        success: true, channelProductId: result.channelProductId,
        productId: savedId ?? undefined,
        duration: Date.now() - productStart, brandWarning,
      };
    }

    // ---- 병렬 배치 실행 ----
    const results: ProductResult[] = [];
    let successCount = 0;
    let errorCount = 0;

    // 동시성 10 → 20 으로 상향. 쿠팡 API 동시 20 처리 검증됨.
    // 카운터 RPC 도 청크 단위로 합산하여 1회만 호출 (이전: 상품당 sequential RPC).
    // PARALLEL_REGISTER 변천:
    //   20 (이전): 폭주. Jimp 동시 처리 + 쿠팡 API 동시 호출이 함수 메모리 1.5~2GB 점유.
    //   10 + 무 stagger (직전): 동시 burst 로 쿠팡 429 다발 → withRetry 백오프로 시간 낭비.
    //   10 + 150ms stagger (현재): 첫 chunk 시작이 1.35s 에 걸쳐 분산 → 쿠팡 5/sec 한도와 호환.
    //                             전체 chunk 완료 시간은 거의 동일하지만 429 retry 거의 0건으로 감소.
    const PARALLEL_REGISTER = 10;
    const STAGGER_MS = 150;
    for (let i = 0; i < products.length; i += PARALLEL_REGISTER) {
      const chunk = products.slice(i, i + PARALLEL_REGISTER);
      const chunkResults = await Promise.allSettled(
        chunk.map((p, j) =>
          new Promise<void>(r => setTimeout(r, j * STAGGER_MS))
            .then(() => registerSingleProduct(p, i + j))
        ),
      );

      // 결과 집계 (RPC 호출 전 동기 처리)
      let chunkProcessed = 0;
      let chunkErrors = 0;
      for (let j = 0; j < chunkResults.length; j++) {
        const result = chunkResults[j];
        const product = chunk[j];

        if (result.status === 'fulfilled') {
          results.push(result.value);
          if (result.value.success) { successCount++; }
          else if (result.value.skipped) { /* 중복 등 — 실패 아님, 집계 제외 */ }
          else { errorCount++; chunkErrors++; }
        } else {
          const errMsg = result.reason instanceof Error ? result.reason.message : '알 수 없는 오류';
          results.push({
            uid: product.uid, productCode: product.productCode, name: product.name,
            success: false, error: errMsg, duration: 0,
            detailedError: classifyError(errMsg, 'API 등록'),
          });
          errorCount++;
          chunkErrors++;
        }
        chunkProcessed++;
      }

      // sh_sync_jobs 카운터 — 청크 1회 batch RPC (이전: 상품당 sequential)
      try {
        const { error: rpcError } = await serviceClient.rpc('increment_sync_job_counts', {
          p_job_id: jobId,
          p_processed: chunkProcessed,
          p_errors: chunkErrors,
        });
        if (rpcError) throw rpcError;
      } catch {
        try {
          await serviceClient.rpc('increment_sync_job_counts_fallback', {
            p_job_id: jobId,
            p_add_processed: chunkProcessed,
            p_add_errors: chunkErrors,
          });
        } catch {
          console.warn(`[batch] Job counter 업데이트 실패 — complete-job에서 보정 예정`);
        }
      }

      // 청크 간 딜레이 제거 — 쿠팡 API throttle 은 withRetry 가 429/503 응답 시
      //  지수 백오프로 자동 처리. 사전 sleep 은 throughput 만 깎고 보호 효과 없음.
    }

    // 도메인 사고 보고 — 등록 partial / 전체 실패 시 어드민이 한눈에 파악 가능
    const totalCount = successCount + errorCount;
    if (totalCount > 0 && errorCount > 0) {
      const failureRate = errorCount / totalCount;
      const failureSamples = results
        .filter((r) => !r.success && !r.skipped)
        .slice(0, 3)
        .map((r) => ({ name: r.name, error: r.error?.slice(0, 200) }));
      const reporter = failureRate >= 0.5 ? logSystemError : logSystemWarn;
      void reporter({
        source: 'megaload/bulk-register/batch-failures',
        category: 'megaload',
        message: `등록 ${errorCount}/${totalCount}건 실패 (${Math.round(failureRate * 100)}%) — batch ${body.batchIndex}`,
        context: { totalCount, errorCount, successCount, batchIndex: body.batchIndex, samples: failureSamples },
      }).catch(() => {});
    }

    // ── 즉시 전파 hook: auto_replicate_enabled 면 등록 성공분을 바로 복제 큐에 ──
    //   실패해도 무시 — reconcile 크론이 백스톱으로 보정(eventually consistent).
    try {
      const newIds = results.filter((r) => r.success && r.productId).map((r) => r.productId as string);
      if (newIds.length > 0) {
        // targetChannels 필드가 오면(신 클라이언트) 그 선택이 곧 전파 대상(빈 배열=전파 안 함).
        // 필드가 없으면(구 클라이언트) 기존 자동전파(설정 기반) 유지 — 하위호환.
        if (Array.isArray(body.targetChannels)) {
          await enqueueSelectedReplication(serviceClient, shUserId, newIds, body.targetChannels);
        } else {
          await enqueueAutoReplication(serviceClient, shUserId, newIds);
        }
      }
    } catch (e) {
      console.warn('[batch] inline 자동전파 enqueue 실패(무시, reconcile 보정):', e instanceof Error ? e.message : e);
    }

    return NextResponse.json({
      batchIndex: body.batchIndex,
      results,
      successCount,
      errorCount,
      ...(certWarnings.length > 0 ? { certWarnings } : {}),
    });
  } catch (err) {
    void logSystemError({ source: 'megaload/bulk-register/batch', error: err }).catch(() => {});
    return NextResponse.json(
      { error: err instanceof Error ? err.message : '배치 등록 실패' },
      { status: 500 },
    );
  }
}
