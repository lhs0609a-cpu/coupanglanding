/**
 * 공유 페이로드 빌더 — batch/route.ts와 preflight/route.ts가 동일한 코드 경로 사용
 *
 * batch/route.ts의 registerSingleProduct 내부 로직 중 페이로드 빌드 부분만 추출.
 * 이미지 업로드, DB 저장, 쿠팡 API 호출 등은 포함하지 않음.
 */

import { buildCoupangProductPayload, type DeliveryInfo, type ReturnInfo, type AttributeMeta, type CertificationInfo, type OptionVariant } from './coupang-product-builder';
import { fillNoticeFields, aiFillRemainingNotices, flattenSourceNotice, type NoticeCategoryMeta, type FilledNoticeCategory, type ExtractedNoticeHints } from './notice-field-filler';
import { extractOptionsEnhanced, type ExtractedOptions } from './option-extractor';
import { polishDisplayName } from './display-name-polish';
import { syncDisplayNameWithOptions } from './display-name-generator';
import { selectWithSeed } from './item-winner-prevention';
import type { PreventionConfig } from './item-winner-prevention';
import type { ExtractedBuyOption } from './coupang-product-builder';
import { generateFaqItems, extractSeoKeywords, generateClosingText } from './story-generator';
import { isFreshProduceCategory, extractFruitInfo, sanitizeFruitClaims, type FruitInfo } from './fruit-compliance';
import { buildOriginEvidence, sanitizeOriginClaims } from './origin-claim-guard';

export interface BuildPayloadProduct {
  uid?: string;
  productCode: string;
  folderPath: string;
  name: string;
  sourceName?: string;  // 원본 상품명 (옵션 추출용)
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
  aiDisplayName?: string;
  aiSellerName?: string;
  originalPrice?: number;
  barcode?: string;
  certifications?: CertificationInfo[];
  /**
   * 공급처가 직접 입력한 원본 상품정보제공고시(네이버 provided-notice 원형).
   * 고시 필드를 상품명 패턴이나 AI 로 추측하기 전에 이 사실값을 먼저 쓴다.
   * 없으면(직접 만든 폴더 등) 기존 경로 그대로 동작한다.
   */
  providedNotice?: unknown;
  optionVariants?: OptionVariant[];
  taxType?: 'TAX' | 'FREE' | 'ZERO';
  adultOnly?: 'EVERYONE' | 'ADULT_ONLY';
  categoryConfidence?: number;
  categoryPath?: string;        // 카테고리 경로 (예: "뷰티>스킨>크림>넥크림")
  ocrSpecs?: Record<string, string>;  // OCR 추출 상품정보 스펙
  displayProductNameOverride?: string;
  manufacturerOverride?: string;
  itemNameOverride?: string;
  unitCountOverride?: number;
  stockOverride?: number;
  maxBuyPerPersonOverride?: number;
  shippingDaysOverride?: number;
  noticeValuesOverride?: Record<string, string>;
  attributeValuesOverride?: Record<string, string>;
  /** 다변량(택1) 상품에서 사용자가 검수 화면에서 고른 옵션값 (예: { "농산물 중량": "5kg" }) */
  buyOptionValuesOverride?: Record<string, string>;
  descriptionOverride?: string;
  storyParagraphsOverride?: string[];
  reviewTextsOverride?: string[];
  contentBlocksOverride?: import('./persuasion-engine').ContentBlock[];
}

export interface BuildPayloadParams {
  product: BuildPayloadProduct;
  vendorId: string;
  deliveryInfo: DeliveryInfo;
  returnInfo: ReturnInfo;
  stock: number;
  noticeOverrides?: Record<string, string>;
  preventionConfig?: PreventionConfig;
  shUserId: string;
  mainImageUrls: string[];
  detailImageUrls: string[];
  reviewImageUrls: string[];
  infoImageUrls: string[];
  descriptionImageUrls?: string[];   // 원본 상세 설명 이미지 — 맨 끝 "상품 상세정보"
  originDescription?: string;         // 원본(DOM) 상품설명 텍스트 — 맨 끝 "상품 상세정보"
  // AI story는 batch에서만 사용 — preflight에서는 빈 값 전달 가능
  aiStoryHtml?: string;
  aiStoryParagraphs?: string[];
  aiReviewTexts?: string[];
  contentBlocks?: import('./persuasion-engine').ContentBlock[];
  // 이미지 타입 분류 (의미적 매칭용)
  detailImageTypes?: string[];
  // 제3자 이미지 (전체 업로드된 URL 풀 — 상품별 랜덤 선정은 내부에서 처리)
  thirdPartyImageUrls?: string[];
  // 배치 내 상품 인덱스 (0-based) — 10개 중 정확히 2개 선택용
  productIndexInBatch?: number;
  // 배치 내 전체 상품 수
  totalProductsInBatch?: number;
  // Wing ID (vendorUserId) — vendorId와 다름
  vendorUserId?: string;
  // 셀러 고유 브랜드 (상품 차별화)
  sellerBrand?: string;
  // 쿠팡 Brand Library 자동 해석 결과 (enrolled+UID검증 통과 시에만 전달). 미설정이면 '자체' 폴백.
  resolvedBrandId?: string;
  resolvedBrandName?: string;
  // 고시정보 빈 필드의 GPT 보강을 생략한다 (룰베이스 결과만 사용).
  // 순수 검증/미리보기(preflight)에서 true — 반복 실행 시 상품당 OpenAI 호출 비용·지연 제거.
  // 실제 등록(batch)·카나리에서는 omit(=false)하여 AI 보강 유지.
  skipAiNoticeFill?: boolean;
}

export interface BuildPayloadResult {
  payload: Record<string, unknown>;
  filledNotices: FilledNoticeCategory[];
  extractedOptions: ExtractedOptions;
}

/**
 * LLM 상세글(description)을 상세페이지 본문 문단 배열로 쪼갠다.
 *   빈 줄 기준 문단 분리 → 문단이 1개뿐이면 단일 줄바꿈으로도 분리(불릿/짧은 문단 대응).
 *   상세 HTML 렌더러(detail-page-builder)가 이 배열을 글-이미지 교차로 렌더한다.
 */
function splitDescriptionToParagraphs(text?: string): string[] {
  const t = String(text || '').trim();
  if (!t) return [];
  let parts = t.split(/\n\s*\n+/).map((s) => s.trim()).filter(Boolean);
  if (parts.length <= 1) parts = t.split(/\n+/).map((s) => s.trim()).filter(Boolean);
  return parts;
}

/**
 * 쿠팡 상품 등록 API 페이로드를 빌드한다.
 * batch/route.ts와 preflight/route.ts에서 동일하게 사용.
 */
export async function buildProductPayload(params: BuildPayloadParams): Promise<BuildPayloadResult> {
  const {
    product, vendorId, deliveryInfo, returnInfo, stock,
    noticeOverrides, preventionConfig, shUserId,
    mainImageUrls, detailImageUrls, reviewImageUrls, infoImageUrls,
    descriptionImageUrls, originDescription,
    aiStoryHtml = '', aiStoryParagraphs = [], aiReviewTexts = [],
    contentBlocks,
    detailImageTypes,
    thirdPartyImageUrls,
    productIndexInBatch,
    totalProductsInBatch,
    vendorUserId,
    sellerBrand,
    resolvedBrandId,
    resolvedBrandName,
    skipAiNoticeFill = false,
  } = params;

  const preventionEnabled = preventionConfig?.enabled ?? false;

  const effectiveDescription = product.descriptionOverride ?? product.description;

  // 사용자가 편집한 스토리/리뷰가 있으면 우선 사용.
  //   ⚠️ 올인원은 storyParagraphsOverride 를 안 보내고 상세글을 descriptionOverride 로 준다.
  //      그런데 상세 HTML 은 description 을 안 쓰고 aiStoryParagraphs 만 렌더 → 예전엔 올인원
  //      LLM 상세글이 페이지에 통째로 누락되고 이미지만 나왔다(실측 확인). 그래서 명시 story 도
  //      서버 AI story 도 없으면 description(=LLM 상세글)을 문단으로 쪼개 본문으로 쓴다.
  const finalStoryParagraphs = (product.storyParagraphsOverride && product.storyParagraphsOverride.length > 0)
    ? product.storyParagraphsOverride
    : (aiStoryParagraphs.length > 0 ? aiStoryParagraphs : splitDescriptionToParagraphs(effectiveDescription));

  const finalReviewTexts = (product.reviewTextsOverride && product.reviewTextsOverride.length > 0)
    ? product.reviewTextsOverride
    : aiReviewTexts;

  // 구매옵션 자동 추출 — 5-Layer Pipeline
  const optionSourceName = product.sourceName || product.name;
  const extracted = await extractOptionsEnhanced({
    productName: optionSourceName,
    displayName: product.name !== optionSourceName ? product.name : undefined,
    categoryCode: product.categoryCode,
    brand: product.brand,
    tags: product.tags,
    description: effectiveDescription,
    ocrSpecs: product.ocrSpecs,
    categoryPath: product.categoryPath,
  });

  // 다변량(택1) 상품에서 사용자가 검수 화면에서 고른 옵션값 적용.
  //   추출기가 후보 2개↑를 "상세페이지 참조"로 둔 것을 사용자 선택값으로 확정한다.
  //   override 문자열은 표시값 그대로(예 "5kg") — unit 없는 농산물 중량 옵션 대상이라 unit은 비운다.
  if (product.buyOptionValuesOverride) {
    for (const opt of extracted.buyOptions) {
      const picked = product.buyOptionValuesOverride[opt.name];
      if (picked != null && picked !== '') {
        // "1000g"·"1.5kg" 처럼 숫자+단위면 단위를 살려 둔다 — 버리면 빌더가 카테고리 첫 단위(kg 등)를
        // 붙여 "1000kg" 가 될 수 있다. 단위가 없는 값(농산물 STRING 등)은 예전처럼 그대로.
        const m = String(picked).trim().match(/^(\d+(?:\.\d+)?)\s*([a-zA-Z가-힣㎖ℓ]+)$/);
        if (m) { opt.value = m[1]; opt.unit = m[2]; } else { opt.value = picked; opt.unit = undefined; }
      }
    }
    // ⚠️ 추출 결과에 **행이 없는** 옵션에 사용자가 값을 직접 입력한 경우(추출 완전실패·택1 그룹 등)
    //    위 루프는 그 값을 그냥 버렸다 — 검수 화면에서 채워도 쿠팡엔 안 올라감(실측 2026-08-06).
    //    이름은 카테고리 buyOption 스키마에서 온 것이므로 그대로 추가한다.
    //    (payload-builder 가 attributeMeta 와 매칭해 단위까지 정규화한다.)
    const knownNames = new Set(extracted.buyOptions.map((o) => o.name));
    for (const [name, picked] of Object.entries(product.buyOptionValuesOverride)) {
      if (!name || !picked || knownNames.has(name)) continue;
      extracted.buyOptions.push({ name, value: picked });
    }
  }

  // 노출상품명(title) 꼬리 spec 처리.
  // - 사용자가 검수 화면에서 직접 편집한 displayProductNameOverride 는 "사용자 의사"로
  //   간주하고 그대로 보존. (과거엔 여기서도 sync 를 돌려 "2.45L 1개" → "2450ml, 2개"
  //   처럼 사용자 입력이 임의로 변형되는 문제가 있었음)
  // - AI 자동생성명(aiDisplayName)만 option-extractor 결과로 꼬리를 교정해서
  //   상품 옵션값과 표기를 일관되게 맞춘다.
  const userEditedDisplayName = product.displayProductNameOverride;
  const rawDisplayName = userEditedDisplayName || product.aiDisplayName;
  //   자동명은 마지막에 정리(카테고리 조각·라벨 찌꺼기·홍보어 도배 제거). 사용자가 직접 고친 이름은 건드리지 않는다.
  const syncedDisplayName = userEditedDisplayName
    ? userEditedDisplayName
    : rawDisplayName
      ? polishDisplayName(syncDisplayNameWithOptions(rawDisplayName, extracted.buyOptions), {
          categoryPath: product.categoryPath, sourceName: product.sourceName,
        })
      : rawDisplayName;

  // ── 과일/신선식품 표시규정 자동 준수 (쿠팡 신뢰관리센터 가이드) ──
  //   원본에서 당도/등급/산지를 추출 → 근거 있으면 노출문구에 근거 표기 + 고시 채움,
  //   없으면 근거 없는 주장(고당도/유명산지/특상품 등)을 노출문구에서 자동 삭제.
  const isFruit = isFreshProduceCategory(product.categoryPath, optionSourceName);
  const fruitInfo: FruitInfo | null = isFruit
    ? extractFruitInfo({
        name: optionSourceName,
        displayName: rawDisplayName,
        tags: product.tags,
        description: effectiveDescription,
        ocrSpecs: product.ocrSpecs,
      })
    : null;
  const fruitGatedDisplayName = isFruit ? sanitizeFruitClaims(syncedDisplayName, fruitInfo) : syncedDisplayName;
  const fruitGatedSellerName = isFruit ? sanitizeFruitClaims(product.aiSellerName, fruitInfo) : product.aiSellerName;

  // ── 원산지·인증 주장 자동생성 차단 (모든 카테고리) ──
  //   근거(셀러 원본) 없는 국내산/자연산/HACCP 등을 노출문구·본문에서 자동 삭제.
  //   셀러가 원본에 직접 기입한 주장은 근거로 인정 → 유지.
  const originEvidence = buildOriginEvidence({
    name: optionSourceName,
    tags: product.tags,
    description: effectiveDescription,
    ocrSpecs: product.ocrSpecs,
    certifications: product.certifications,
  });
  // 제목(노출/등록상품명): 토큰형 → 인증 명칭까지 제거
  const gatedDisplayName = sanitizeOriginClaims(fruitGatedDisplayName, originEvidence, { includeCert: true });
  const gatedSellerName = sanitizeOriginClaims(fruitGatedSellerName, originEvidence, { includeCert: true });

  // 추출된 옵션값을 notices용 hints로 변환
  const noticeHints: ExtractedNoticeHints = {};
  for (const opt of extracted.buyOptions) {
    if (opt.unit === 'ml' || opt.name.includes('용량')) noticeHints.volume = `${opt.value}${opt.unit || 'ml'}`;
    if (opt.unit === 'g' || opt.name.includes('중량')) noticeHints.weight = `${opt.value}${opt.unit || 'g'}`;
    if (opt.name.includes('색상') || opt.name.includes('컬러')) noticeHints.color = opt.value;
    if (opt.name.includes('사이즈') || opt.name.includes('크기')) noticeHints.size = opt.value;
    if (opt.name === '수량') noticeHints.count = `${opt.value}${opt.unit || '개'}`;
  }
  // 과일 근거를 고시 hints에 주입 (원산지/당도/등급)
  if (fruitInfo) {
    if (fruitInfo.brix != null) noticeHints.brix = `${fruitInfo.brix}brix`;
    if (fruitInfo.grade) noticeHints.grade = fruitInfo.grade;
    if (fruitInfo.origin) noticeHints.origin = fruitInfo.origin;
  }

  // 공급처 원본 고시정보 — 있으면 패턴/AI 추측보다 앞선다(사용자 override 다음 순위).
  //   소싱이 네이버 provided-notice 를 그대로 담아 오므로 품목·용량·원산지·생산자·보관방법이
  //   사실 그대로 채워진다. 없으면(직접 만든 폴더 등) 지금까지의 경로 그대로 동작한다.
  const sourceNotice = flattenSourceNotice(product.providedNotice);

  // notices 자동채움 — 1차: 룰베이스 (notice-field-filler 의 패턴 매칭)
  const mergedNoticeOverrides = { ...(noticeOverrides || {}), ...(product.noticeValuesOverride || {}) };
  const ruleFilledNotices = fillNoticeFields(
    product.noticeMeta || [],
    { name: product.name, brand: product.brand, tags: product.tags, description: effectiveDescription },
    returnInfo.afterServiceContactNumber,
    Object.keys(mergedNoticeOverrides).length > 0 ? mergedNoticeOverrides : undefined,
    noticeHints,
    product.categoryPath || product.name,
    sourceNotice,
  );
  // 2차: 룰베이스가 "상세페이지 참조" 폴백한 필드만 GPT-4o-mini 로 보강.
  // OPENAI_API_KEY 없으면 silently skip → 룰베이스 결과 그대로 사용.
  // ⚠️ skipAiNoticeFill(preflight 등 순수 검증): AI 호출 생략하고 룰베이스 결과만 사용한다.
  //   preflight 는 카테고리 변경마다 반복 실행 → 매번 상품당 OpenAI 호출 시 비용·지연 폭증.
  //   구조 검증엔 룰베이스 placeholder("상세페이지 참조")로 필수 필드가 충족되어 pass/fail 불변.
  //   실제 등록(batch)·카나리에서는 AI 보강을 그대로 적용.
  const filledNotices = skipAiNoticeFill
    ? ruleFilledNotices
    : await aiFillRemainingNotices(
        ruleFilledNotices,
        product.name,
        product.categoryPath,
        product.brand,
      );

  // 아이템위너 방지 시드 + 레이아웃 변형
  // prevention enabled면 항상 시드 생성 (바코드 제거, 브랜드 고유화 등에 사용)
  const preventionSeed = preventionEnabled
    ? `${shUserId}:${product.productCode}`
    : undefined;
  const LAYOUT_VARIANTS = ['A', 'B', 'C', 'D'];
  const detailLayoutVariant = preventionEnabled && preventionConfig?.detailPageVariation
    ? selectWithSeed(LAYOUT_VARIANTS, shUserId)
    : undefined;

  // SEO 데이터 자동 생성 (상세페이지 7섹션 구조용)
  const categoryPath = product.categoryPath || product.name;
  const productIndex = parseInt(product.productCode.replace(/\D/g, ''), 10) || 0;
  const seoKeywords = extractSeoKeywords(product.name, categoryPath, shUserId, productIndex);
  const faqItems: ReturnType<typeof generateFaqItems> = [];
  const closingText = generateClosingText(product.name, categoryPath, shUserId, productIndex);

  // 제3자(스톡) 이미지 자동 삽입 제거 — 사용자 의도와 무관한 'CS CENTER 위탁배송' 등의
  // 풀 이미지가 상세페이지에 자동 삽입되는 동작 차단. 사용자가 폴더에 직접 넣은 경우에도
  // 별도 명시 UI가 도입되기 전까지는 비활성.
  const selectedThirdPartyUrls: string[] = [];

  // 페이로드 빌드
  const effectiveStock = product.stockOverride ?? stock;
  const payload = buildCoupangProductPayload({
    vendorId,
    product: {
      folderPath: product.folderPath,
      productCode: product.productCode,
      productJson: { name: optionSourceName, brand: product.brand, tags: product.tags, description: effectiveDescription, price: product.sourcePrice },
      mainImages: product.mainImages,
      detailImages: product.detailImages,
      infoImages: product.infoImages,
      reviewImages: product.reviewImages,
    },
    sellingPrice: product.sellingPrice,
    categoryCode: product.categoryCode,
    mainImageUrls,
    detailImageUrls,
    deliveryInfo,
    returnInfo,
    stock: effectiveStock,
    brand: product.brand,
    filledNotices,
    // 쿠팡 고시 형식으로 깎이기 전의 원본 고시 — 쿠팡 고시에 칸이 없는 항목
    // (사료 "주원료" 등)을 필수 구매옵션 값으로 쓰려면 원문이 필요하다.
    sourceNoticeValues: sourceNotice,
    attributeMeta: product.attributeMeta || [],
    attributeValues: product.attributeValuesOverride,
    reviewImageUrls,
    infoImageUrls,
    descriptionImageUrls,
    originDescription,
    aiStoryHtml: sanitizeOriginClaims(
      isFruit ? sanitizeFruitClaims(aiStoryHtml, fruitInfo) : aiStoryHtml,
      originEvidence,
    ),
    aiStoryParagraphs: finalStoryParagraphs.map((p) => {
      const fruitGated = isFruit ? (sanitizeFruitClaims(p, fruitInfo) || p) : p;
      return sanitizeOriginClaims(fruitGated, originEvidence) || fruitGated;
    }),
    aiReviewTexts: finalReviewTexts,
    extractedBuyOptions: extracted.buyOptions as ExtractedBuyOption[],
    totalUnitCount: product.unitCountOverride ?? extracted.totalUnitCount,
    displayProductName: gatedDisplayName,
    sellerProductName: gatedSellerName,
    manufacturer: product.manufacturerOverride,
    maximumBuyForPerson: product.maxBuyPerPersonOverride,
    outboundShippingTimeDay: product.shippingDaysOverride,
    originalPrice: product.originalPrice,
    barcode: product.barcode,
    certifications: product.certifications,
    optionVariants: product.optionVariants,
    taxType: product.taxType,
    adultOnly: product.adultOnly,
    preventionSeed,
    detailLayoutVariant,
    categoryPath,
    seoKeywords,
    searchTagsOverride: product.searchTagsOverride,
    faqItems,
    closingText: sanitizeOriginClaims(
      isFruit ? sanitizeFruitClaims(closingText, fruitInfo) : closingText,
      originEvidence,
    ),
    contentBlocks: product.contentBlocksOverride || contentBlocks,
    detailImageTypes,
    thirdPartyImageUrls: selectedThirdPartyUrls,
    vendorUserId,
    sellerBrand,
    brandId: resolvedBrandId,
    brandNameOverride: resolvedBrandName,
  });

  return { payload, filledNotices, extractedOptions: extracted };
}
