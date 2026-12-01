// ============================================================
// 쿠팡 상품 등록 페이로드 빌더
// 쿠팡 OpenAPI v2 상품 등록 스펙에 맞춰 빌드
//
// 개선사항:
// - buyOptions ↔ attributes 분리 (구매옵션은 item-level, 속성은 attributes)
// - 멀티옵션 상품 지원 (색상×사이즈 조합 → 여러 item)
// - KC인증 지원 (certifications)
// - 할인가 표시 (originalPrice ≠ salePrice)
// - 바코드 지원
// - deliveryMethod 오타 수정
// ============================================================

import type { LocalProduct } from './local-product-reader';
import type { FilledNoticeCategory } from './notice-field-filler';
import { buildRichDetailPageHtml } from './detail-page-builder';
import { shuffleWithSeed, selectWithSeed } from './item-winner-prevention';
import { stringToSeed } from './seeded-random';
import { generateEAN13 } from './barcode-generator';
import { checkCompliance, containsForbiddenTerm } from './compliance-filter';
import { isProtectedCoupangBrand } from './brand-checker';
import { buildSearchTags } from './search-tags';
import {
  isFreeTextBuyOption,
  isPlaceholderOptionValue,
  resolveBuyOptionFromNotice,
  resolveBuyOptionFromText,
  type NoticeField,
} from './buy-option-value';
import type { ContentBlock } from './fragment-composer';

/**
 * 필수 구매옵션 값을 끝내 못 찾았을 때 던지는 에러.
 *
 * 등록 경로에서는 그대로 차단이 맞다 — 값을 지어내면 쿠팡이 전량 거부한다.
 * 다만 **미리보기(검수) 경로는 사용자가 그 값을 입력하는 화면**이므로, 호출측이
 * 이 타입을 보고 "미리보기는 살리고 막힌 항목만 알려주는" 처리를 할 수 있어야 한다.
 * (평범한 Error 로 던지면 미리보기 500 → 고시정보·속성 섹션이 통째로 사라져
 *  "경고는 뜨는데 고칠 칸이 없는" 막다른 길이 된다. 2026-10-13 실측)
 */
export class UnresolvedBuyOptionError extends Error {
  readonly attributeTypeNames: string[];
  readonly categoryCode: string;

  constructor(attributeTypeNames: string[], categoryCode: string) {
    super(
      `필수 구매옵션 값을 상품정보에서 찾지 못했습니다: ${attributeTypeNames.join(', ')} `
      + `(카테고리 ${categoryCode}) — 검증 단계에서 직접 입력해주세요. `
      + `쿠팡은 구매옵션 값으로 "상세페이지 참조" 같은 문구를 허용하지 않습니다.`,
    );
    this.name = 'UnresolvedBuyOptionError';
    this.attributeTypeNames = attributeTypeNames;
    this.categoryCode = categoryCode;
  }
}


// ---- 입력 타입 ----

export interface DeliveryInfo {
  deliveryCompanyCode: string;
  deliveryChargeType: 'FREE' | 'NOT_FREE' | 'CONDITIONAL_FREE';
  deliveryCharge: number;
  freeShipOverAmount: number;
  deliveryChargeOnReturn: number;
  outboundShippingPlaceCode: string;
}

export interface ReturnInfo {
  returnCenterCode: string;
  returnCharge: number;
  companyContactNumber: string;
  afterServiceContactNumber: string;
  afterServiceInformation: string;
  // 쿠팡 필수 필드
  returnChargeName?: string;
  returnZipCode?: string;
  returnAddress?: string;
  returnAddressDetail?: string;
}

export interface AttributeMeta {
  attributeTypeName: string;
  required: boolean;
  dataType: string;
  basicUnit?: string;       // API 기본 단위 (예: "개", "g", "ml")
  usableUnits?: string[];   // 사용 가능 단위 목록
  exposed?: string;         // "EXPOSED" = 구매옵션, "NONE" = 검색속성
  groupNumber?: string;     // 택1 그룹 번호 ("1", "2", "NONE")
  attributeValues?: { attributeValueName: string }[];
}

/** 추출된 구매옵션 (item-level 반영용, attributes와 별도) */
export interface ExtractedBuyOption {
  name: string;
  value: string;
  unit?: string;
}

/** option-extractor에서 계산된 총 수량 (perCount × count) */
// totalUnitCount는 BuildCoupangPayloadParams에서 직접 받음

/** KC인증 정보 */
export interface CertificationInfo {
  certificationType: string;     // 'KC_CERTIFICATION' | 'OVERSEAS_CERTIFICATION' | etc.
  certificationCode?: string;    // 인증번호 (예: SU05016-21001)
  certificationOrganization?: string; // 인증기관
}

/** 멀티옵션 변형 (색상×사이즈 등 조합별 item) */
export interface OptionVariant {
  optionName: string;      // 옵션 표시명 (예: "블랙 / M")
  salePrice: number;
  originalPrice?: number;
  stock?: number;
  barcode?: string;
  sku?: string;            // 개별 SKU (없으면 자동 생성)
  mainImageUrls?: string[];  // 옵션별 대표이미지 (없으면 공통 사용)
  /** 이 옵션 **자신의** 구매옵션 값(중량·개수 등). 있으면 아이템별 attributes 를 따로 만든다. */
  buyOptions?: ExtractedBuyOption[];
  /** 이 옵션의 총 수량(unitCount). 없으면 상품 공통값. */
  unitCount?: number;
}

export interface BuildCoupangPayloadParams {
  vendorId: string;
  product: LocalProduct;
  sellingPrice: number;
  categoryCode: string;
  mainImageUrls: string[];
  detailImageUrls: string[];
  deliveryInfo: DeliveryInfo;
  returnInfo: ReturnInfo;
  stock?: number;
  brand?: string;
  manufacturer?: string;
  maximumBuyForPerson?: number;
  outboundShippingTimeDay?: number;
  // 가격
  originalPrice?: number;          // 정가 (할인 태그용, 미설정 시 sellingPrice 사용)
  // 동적 notices / attributes / 리치 상세페이지
  filledNotices?: FilledNoticeCategory[];
  /**
   * 원본(공급처) 상품정보제공고시 원문 — 쿠팡 고시 형식으로 깎이기 전의 값.
   * 쿠팡 고시에 칸이 없는 항목(사료 "주원료" 등)을 구매옵션 값으로 쓰기 위해 필요하다.
   */
  sourceNoticeValues?: Record<string, string>;
  attributeMeta?: AttributeMeta[];
  attributeValues?: Record<string, string>;
  reviewImageUrls?: string[];
  infoImageUrls?: string[];
  aiStoryHtml?: string;
  aiStoryParagraphs?: string[];
  aiReviewTexts?: string[];
  consignmentImageUrls?: string[];
  thirdPartyImageUrls?: string[];   // 제3자 이미지 URLs (랜덤 선정된 2장)
  originDescription?: string;        // 원본(DOM) 상품설명 텍스트 — 맨 끝 "상품 상세정보"
  descriptionImageUrls?: string[];   // 원본 상세 설명 이미지 — 맨 끝 "상품 상세정보"
  // 구매옵션 (option-extractor 추출값 — item-level 반영용)
  extractedBuyOptions?: ExtractedBuyOption[];
  // 총 수량 (option-extractor의 totalUnitCount — perCount × count)
  totalUnitCount?: number;
  // AI 생성 상품명
  displayProductName?: string;
  sellerProductName?: string;
  // 셀러 고유 브랜드 (상품 차별화)
  sellerBrand?: string;
  // 쿠팡 Brand Library 에서 자동 해석된 brandId (enrolled + UID검증 통과 시에만 전달).
  //  설정되면 payload.brandId 로 전송하고 brand 필드도 매칭 브랜드명(brandNameOverride)으로 덮어쓴다.
  //  미설정(대다수)이면 기존 '자체'/sellerBrand 폴백 동작 그대로 — 회귀 0.
  brandId?: string;
  brandNameOverride?: string;
  // KC인증
  certifications?: CertificationInfo[];
  // 멀티옵션 (제공 시 sellerProductItemList에 여러 item 생성)
  optionVariants?: OptionVariant[];
  // 바코드 (단일 옵션일 때)
  barcode?: string;
  // 세금/성인/해외 설정
  taxType?: 'TAX' | 'FREE' | 'ZERO';
  adultOnly?: 'EVERYONE' | 'ADULT_ONLY';
  parallelImported?: 'NOT_PARALLEL_IMPORTED' | 'PARALLEL_IMPORTED';
  overseasPurchased?: 'NOT_OVERSEAS_PURCHASED' | 'OVERSEAS_PURCHASED';
  pccNeeded?: boolean;
  // 아이템위너 방지
  preventionSeed?: string;            // 셀러ID 등 — 이미지 셔플 시드
  detailLayoutVariant?: string;       // 상세페이지 레이아웃 변형 (A/B/C/D)
  // 카테고리 경로 (예: "뷰티>스킨>크림>넥크림") — generalProductName, 고시정보 폴백에 사용
  categoryPath?: string;
  // SEO 상세페이지 신규 필드
  seoKeywords?: string[];
  /**
   * 검수 화면에서 확정한 검색어 태그(로컬 에이전트가 뽑은 쿠팡 연관검색어 포함).
   * 여기 있는 말이 1순위 후보다 — 사람이 보고 넘긴 것이라 생성기 키워드보다 우선한다.
   * 그래도 규칙 검사(금지어·타사 브랜드·중복)는 똑같이 통과해야 한다.
   */
  searchTagsOverride?: string[];
  faqItems?: { question: string; answer: string }[];
  closingText?: string;
  // V2: 설득형 콘텐츠 블록
  contentBlocks?: import('./persuasion-engine').ContentBlock[];
  // 이미지 타입 분류 (의미적 매칭용)
  detailImageTypes?: string[];
  // Wing ID (vendorUserId) — vendorId와 다름, DB에서 조회하여 전달
  vendorUserId?: string;
  // 카테고리별 attribute alias 학습 결과 (우리 buyOption 이름 ↔ 쿠팡 라이브 attribute 이름)
  // 빈 배열이면 단위 fallback 만 작동. 학습된 alias 가 있으면 우선 매칭.
  attributeAliases?: { buyOptionName: string; buyOptionUnit: string; attributeTypeName: string }[];
}

// 쿠팡 판매가는 10원 단위만 허용 (1원 단위 입력 불가). 등록 전 강제 반올림.
function round10(n: number): number {
  return Math.round((Number(n) || 0) / 10) * 10;
}

// ---- HTML 이스케이프 (XSS 방어) ----

function escHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * AI 생성 HTML에서 위험한 태그/속성을 제거
 * <script>, <iframe>, <object>, <embed> 태그 제거
 * on* 이벤트 핸들러 제거
 * javascript: URL 제거
 */
function sanitizeHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, '')
    .replace(/<iframe[\s\S]*?\/?>/gi, '')
    .replace(/<object[\s\S]*?<\/object>/gi, '')
    .replace(/<embed[\s\S]*?\/?>/gi, '')
    .replace(/\s+on\w+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/href\s*=\s*(?:"javascript:[^"]*"|'javascript:[^']*')/gi, 'href="#"')
    .replace(/src\s*=\s*(?:"javascript:[^"]*"|'javascript:[^']*')/gi, 'src=""');
}

// ---- 쿠팡 상품명 금지어 필터 (compliance-filter 기반) ----

// 쿠팡 상품명에 추가로 허용되지 않는 특수문자 (규제 금지어와 별도)
const EXTRA_SPECIAL_CHARS = /[!@#$%^&*=+|\\{}[\]<>~`]/g;

function cleanProductName(name: string, categoryContext?: string): string {
  let cleaned = name.trim();

  // 0) "상세페이지 참조" 등 소싱 잔여 구문 제거
  cleaned = cleaned.replace(/상세\s*페이지\s*참조|상품\s*상세\s*참조|상세\s*설명\s*참조|본문\s*참조|상페\s*참조|이미지\s*참조/gi, '');

  // 1) 특수문자 제거 (쿠팡 기본 정책)
  cleaned = cleaned.replace(EXTRA_SPECIAL_CHARS, '');

  // 2) 규제 금지어 자동 제거 (error severity)
  const result = checkCompliance(cleaned, { removeErrors: true, categoryContext });
  cleaned = result.cleanedText;

  // 위반 로깅 (디버그)
  if (result.violations.length > 0) {
    console.log(
      `[compliance] 상품명 금지어 감지: ${result.violations.map((v) => `${v.label}(${v.category})`).join(', ')} | 원본: "${name}"`,
    );
  }

  // 빈 문자열 폴백
  if (!cleaned) {
    cleaned = name.trim().replace(/[!@#$%^&*=+|\\{}[\]<>~`]/g, '').replace(/\s+/g, ' ');
    if (!cleaned) cleaned = '상품';
  }
  if (cleaned.length > 100) {
    cleaned = cleaned.slice(0, 100);
  }
  return cleaned;
}

// ---- 빌드 함수 ----

export function buildCoupangProductPayload(
  params: BuildCoupangPayloadParams,
): Record<string, unknown> {
  const {
    vendorId,
    product,
    sellingPrice,
    categoryCode,
    mainImageUrls,
    detailImageUrls,
    deliveryInfo,
    returnInfo,
    stock = 999,
    brand,
    manufacturer,
    maximumBuyForPerson = 0,
    outboundShippingTimeDay = 3,
    originalPrice,
    filledNotices,
    sourceNoticeValues,
    attributeMeta,
    attributeValues,
    reviewImageUrls,
    infoImageUrls,
    aiStoryHtml,
    aiStoryParagraphs,
    aiReviewTexts,
    consignmentImageUrls,
    thirdPartyImageUrls,
    extractedBuyOptions,
    displayProductName,
    sellerProductName,
    certifications,
    optionVariants,
    barcode,
    taxType = 'TAX',
    adultOnly = 'EVERYONE',
    parallelImported = 'NOT_PARALLEL_IMPORTED',
    overseasPurchased = 'NOT_OVERSEAS_PURCHASED',
    pccNeeded = false,
    preventionSeed,
    detailLayoutVariant,
    categoryPath,
    seoKeywords,
    searchTagsOverride,
    faqItems,
    closingText,
    contentBlocks,
    detailImageTypes,
    vendorUserId,
    sellerBrand,
    brandId,
    brandNameOverride,
    originDescription,
    descriptionImageUrls,
  } = params;

  // ---- 1. 상품명 정리 ----
  // 노출명(displayProductName) 자동생성 실패 시 처리:
  //   - 과거: 무조건 차단 → 특정 상품이 무한 재시도/미등록 + 로그 폭주.
  //   - 변경: **원본 상품명(name/title)이 있으면 그걸로 폴백**(SEO 미흡하나 미등록보다 나음).
  //   - 단 원본명도 없으면(판매자코드 placeholder 뿐) 차단 유지 — "판매자코드 그대로 노출" 사고 방지.
  const rawName = product.productJson.name || product.productJson.title || `상품_${product.productCode}`;
  let effectiveDisplayName = (displayProductName || '').trim();
  if (!effectiveDisplayName) {
    const fallbackBase = (product.productJson.name || product.productJson.title || '').trim();
    if (!fallbackBase) {
      throw new Error(
        `노출상품명(displayProductName)이 비어있고 원본 상품명도 없습니다 — 직접 입력 후 다시 등록해주세요. (productCode: ${product.productCode})`,
      );
    }
    console.warn(`[payload-builder] ⚠️ 노출명 자동생성 실패 → 원본명 폴백 "${fallbackBase.slice(0, 40)}" (productCode: ${product.productCode})`);
    effectiveDisplayName = fallbackBase;
  }
  // ⚠️ categoryPath 를 넘긴다 — 안 넘기면 상세글에만 적용되던 카테고리 예외(도서 제목의 "치료·유기농",
  //    생활용품의 "살균", 패션의 "베스트(조끼)")가 상품명에서만 빠져 제목이 깨진다.
  const productName = cleanProductName(effectiveDisplayName, categoryPath);

  // 셀러별 고유 코드: preventionSeed(shUserId:productCode) 해시 → 4자리 hex
  // 같은 셀러+같은 상품 = 항상 같은 코드, 다른 셀러+같은 상품 = 다른 코드
  const sellerHash = preventionSeed
    ? stringToSeed(preventionSeed).toString(16).slice(0, 4).toUpperCase()
    : '';
  const uniqueProductCode = sellerHash
    ? `${sellerHash}-${product.productCode}`
    : product.productCode;

  const resolvedSellerName = sellerProductName
    ? cleanProductName(sellerProductName.replace(product.productCode, uniqueProductCode), categoryPath)
    : productName;

  // brand: 셀러 자체 브랜드 우선 → 없으면 안전 폴백 '자체'.
  // ⚠️ 원본 메이커 브랜드(rawBrand) passthrough 금지 — 두 가지 사고를 막는다:
  //   1) 아이템위너: 원본 브랜드로 보내면 기존 카탈로그에 매칭됨.
  //   2) 상표 충돌: 옛 코드 `rawBrand.slice(0,2)` 가 "현대농산"→"현대"(Hyundai),
  //      "삼성전자"→"삼성" 처럼 쿠팡 등록 보호상표를 만들어 "브랜드 ID가 필요합니다" 에러.
  //   위탁/사입 상품은 셀러 자체 브랜드(WING 등록)로 보내는 게 정석.
  const rawBrand = brand || product.productJson.brand || '';
  // 무브랜드 폴백 — ⚠️ 2026-06 정책: brandId 없이 brand'명'(과거 '비브랜드' 포함)을 보내면
  //  쿠팡이 "WING 브랜드관리에 등록된 브랜드냐"를 검사 → 미등록이면 "브랜드 ID가 필요합니다" 에러.
  //  따라서 무브랜드는 brand 를 빈값으로 두고 payload 에서 필드 자체를 생략(아래 조건부 전송).
  const NO_BRAND = '';
  const candidateBrand = (sellerBrand && sellerBrand.trim()) || NO_BRAND;
  // 후보(셀러 브랜드)가 보호상표와 충돌하면 안전 폴백 — brandId 요구 에러 원천 차단.
  let resolvedBrand = isProtectedCoupangBrand(candidateBrand) ? NO_BRAND : candidateBrand;
  // ★ 자동 해석된 brandId(enrolled+UID검증 통과)가 있으면 그 브랜드로 등록 — 정품 리셀 경로.
  //   이때만 실 브랜드명을 brand 필드로 전송(아이템위너/상표충돌은 enrolled+brandId 로 정당).
  if (brandId && brandNameOverride && brandNameOverride.trim()) {
    resolvedBrand = brandNameOverride.trim();
    console.log(`[payload-builder] ✅ brandId 자동해석 적용: brandId=${brandId}, brand="${resolvedBrand}" | "${rawName}"`);
  } else if (!sellerBrand) {
    console.warn(`[payload-builder] ⚠️ sellerBrand 미설정 → brand "${NO_BRAND}" 폴백 | "${rawName}"`);
  } else if (resolvedBrand === NO_BRAND && candidateBrand !== NO_BRAND) {
    console.warn(`[payload-builder] ⚠️ sellerBrand "${candidateBrand}" 보호상표 충돌 → "${NO_BRAND}" 폴백 | "${rawName}"`);
  }
  // manufacturer: 셀러 브랜드가 있으면 제조사에도 적용
  const resolvedManufacturer = preventionSeed
    ? (sellerBrand || '자체제조')
    : (manufacturer
      || (product.productJson as Record<string, unknown>).manufacturer as string
      || rawBrand
      || '자체제조');

  // ---- 2. 대표이미지 (REPRESENTATION) ----
  // 빈 문자열/falsy 값만 제거 (preflight-placeholder URL은 프리플라이트에서 유효)
  const validMainImageUrls = mainImageUrls.filter(Boolean);
  // 아이템위너 방지: 대표이미지(1번)는 고정, 나머지만 셔플
  const sliced = validMainImageUrls.slice(0, 10);
  const orderedImageUrls = preventionSeed && sliced.length > 1
    ? [sliced[0], ...shuffleWithSeed(sliced.slice(1), preventionSeed)]
    : sliced;
  // 쿠팡: REPRESENTATION은 1개만 허용, 나머지는 DETAIL
  const images = orderedImageUrls.map((url, i) => ({
    imageOrder: i,
    imageType: i === 0 ? 'REPRESENTATION' : 'DETAIL',
    cdnPath: url,
    vendorPath: url,
  }));

  // ---- 3. 상세페이지 (contents) ----
  console.log(`[payload-builder] 상세페이지 이미지: detail=${detailImageUrls.length}, review=${reviewImageUrls?.length || 0}, info=${infoImageUrls?.length || 0}, consignment=${consignmentImageUrls?.length || 0}, thirdParty=${thirdPartyImageUrls?.length || 0}, noticeFields=${filledNotices?.[0]?.noticeCategoryDetailName?.length || 0}`);
  const hasRichContent = aiStoryHtml || aiStoryParagraphs?.length
    || (reviewImageUrls && reviewImageUrls.length > 0)
    || (infoImageUrls && infoImageUrls.length > 0);
  let detailHtml: string;

  // ---- 상세페이지 텍스트 compliance 필터링 (쿠팡 AI 검수 대응) ----
  const complianceCtx = categoryPath;
  // 카테고리 leaf 토큰은 금칙어 제거에서 보호 — 카테고리 자체 명칭("탈모관리기"의 "탈모",
  // "충격흡수 매트"의 "충격" 등)이 제거되어 상품 정체성이 사라지는 것을 막는다.
  const complianceSafeWords = (() => {
    const leaf = (categoryPath || '').split('>').pop()?.trim() || '';
    if (!leaf) return undefined;
    return new Set<string>([leaf, ...leaf.split(/[\s/,()\[\]]+/).filter(t => t.length >= 2)]);
  })();
  const cleanText = (t: string) => {
    const { cleanedText } = checkCompliance(t, { removeErrors: true, categoryContext: complianceCtx, categorySafeWords: complianceSafeWords });
    return cleanedText || t;
  };
  const safeParagraphs = aiStoryParagraphs?.map(cleanText);
  const safeReviewTexts = aiReviewTexts?.map(cleanText);
  const safeFaqItems = faqItems?.map(f => ({ question: f.question, answer: cleanText(f.answer) }));
  const safeClosingText = closingText ? cleanText(closingText) : closingText;
  const safeSeoKeywords = seoKeywords?.filter(k => !containsForbiddenTerm(k));
  const safeContentBlocks: ContentBlock[] | undefined = contentBlocks?.map(b => ({
    ...b,
    content: cleanText(b.content),
    subContent: b.subContent ? cleanText(b.subContent) : b.subContent,
    items: b.items?.map(cleanText),
    emphasis: b.emphasis ? cleanText(b.emphasis) : b.emphasis,
  }));
  const safeStoryHtml = aiStoryHtml ? cleanText(aiStoryHtml) : aiStoryHtml;
  // 원본(DOM) 상품설명 — 명시 파라미터(originDescription)로 받는다. ⚠️ product.productJson.description
  //   은 상류(preflight)에서 LLM 스토리로 덮여 있어 여기 쓰면 본문이 중복된다. compliance 필터 통과.
  const safeOriginDescription = originDescription ? cleanText(String(originDescription)) : undefined;

  if (hasRichContent) {
    detailHtml = sanitizeHtml(buildRichDetailPageHtml({
      productName,
      brand: resolvedBrand,
      aiStoryParagraphs: safeParagraphs,
      aiStoryHtml: safeStoryHtml,
      reviewImageUrls,               // 사용자가 선택한 리뷰이미지
      reviewTexts: safeReviewTexts,  // 사용자 편집 또는 AI 생성 리뷰텍스트
      detailImageUrls,               // ★ 사용자가 선택한 이미지만 사용
      infoImageUrls,                 // 상품정보(product_info) — 사용자 폴더 이미지
      consignmentImageUrls: [],      // 위탁판매 이미지 제거
      thirdPartyImageUrls,           // 제3자(스톡) 이미지 — preflight에서 그룹/시드 기반 선정
      seoKeywords: safeSeoKeywords,
      faqItems: [],                  // Q&A 제거
      closingText: safeClosingText,
      categoryPath,
      contentBlocks: safeContentBlocks,
      detailImageTypes,
      noticeFields: filledNotices?.[0]?.noticeCategoryDetailName?.map(f => ({
        name: f.noticeCategoryDetailName,
        value: f.content,
      })),
      originDescription: safeOriginDescription,
      descriptionImageUrls,
    }, detailLayoutVariant));
  } else {
    detailHtml = buildSimpleDetailHtml(detailImageUrls, productName);
  }

  const contents = detailHtml
    ? [{
        contentsType: 'TEXT',
        contentDetails: [{ content: detailHtml, detailType: 'TEXT' }],
      }]
    : [];

  // ---- 4. 상품정보제공고시 (notices) ----
  // filledNotices가 있으면 flattenNotices()로 변환, 없으면 빈 배열 전송
  // 쿠팡 API는 notices 키 필수 — 생략하면 oneOf 다중 매칭 에러 발생
  const noticeCategories: FilledNoticeCategory[] = filledNotices && filledNotices.length > 0
    ? filledNotices
    : [];
  const hasNotices = noticeCategories.length > 0;
  console.log(`[payload-builder] notices: source=${hasNotices ? 'API_META' : 'OMITTED'}, category="${noticeCategories[0]?.noticeCategoryName || 'N/A'}", fields=${noticeCategories[0]?.noticeCategoryDetailName?.length || 0}`);

  // ---- 5. attributes (카테고리 필수 속성 + 구매옵션) ----
  // 쿠팡 API: attributes에 필수 속성 + 구매옵션(exposed) 모두 포함
  //
  // 핵심: extractedBuyOptions(option-extractor에서 정확히 추출한 값)가
  //       metaAttributes(buildAttributes 폴백값)보다 우선해야 함!
  //       이전 버그: buildAttributes()가 "상세페이지 참조" 폴백 먼저 채움
  //       → alreadyExists 체크로 정확한 추출값 버림 → API 에러
  /**
   * 구매옵션 값 → 쿠팡 attributes. 옵션별 등록(optionVariants)에서는 **아이템마다** 자기 중량·개수로
   * 따로 계산해야 한다 — 예전엔 대표 1벌을 모든 아이템이 공유해서 300g/1kg 옵션이 같은 중량으로 올라갈 뻔했다.
   */
  const computeAttributes = (extractedBuyOptions: ExtractedBuyOption[] | undefined) => {
    const metaAttributes = buildAttributes(attributeMeta, attributeValues);

    // ⚠️ attributeMeta 비어있으면 경고 (구매옵션 미전송 → API 에러 가능)
    if (!attributeMeta || attributeMeta.length === 0) {
      console.error(`[payload-builder] 🚨 attributeMeta 비어있음! 카테고리=${categoryCode} → 구매옵션/필수속성 미전송 → API 에러 가능`);
    } else if (metaAttributes.length === 0) {
      const exposedCount = attributeMeta.filter(a => a.exposed === 'EXPOSED').length;
      const mandatoryCount = attributeMeta.filter(a => a.required).length;
      console.error(`[payload-builder] 🚨 buildAttributes 결과 0개! meta=${attributeMeta.length}개(EXPOSED=${exposedCount}, MANDATORY=${mandatoryCount}) → 필터링 로직 확인 필요`);
    }

    // extractedBuyOptions로 metaAttributes 값 교체
    // 추출값이 있는 속성만 마킹 (택1 그룹 처리에 사용)
    const extractedAttrNames = new Set<string>();
    if (extractedBuyOptions) {
      for (const opt of extractedBuyOptions) {
        if (!opt.value) continue;

        // 쿠팡 공식 스펙: NUMBER 타입 attributeValueName = "숫자+단위" 형식 필수
        //   예: "90정" (O), "1개" (O), "200ml" (O), "90" (X — 단위 누락)
        //   ⚠️ 단위는 반드시 usableUnits 배열 안에 있어야 유효!
        //      basicUnit이 usableUnits에 없으면 사용 불가 (검증 에러 발생)
        //
        //   STRING 타입: 자유 텍스트. 단위 부착 금지 (basicUnit="없음" 같은 ENUM-text
        //   sentinel이 함께 들어오면 "17없음" anomaly 생성됨).
        let attrValue: string;

        // 매칭되는 attributeMeta 찾기 (단위 정보 참조)
        const matchedMeta = attributeMeta?.find(m => m.attributeTypeName === opt.name)
          || attributeMeta?.find(m => normalizeAttrName(m.attributeTypeName) === normalizeAttrName(opt.name));

        // STRING dataType: 단위 부착 절대 금지 (농산물/수산물 중량 등 basicUnit="없음")
        const isStringType = matchedMeta?.dataType === 'STRING';
        // basicUnit="없음" 은 literal sentinel — 단위 없음을 의미. 부착하면 UI "17없음" anomaly.
        const basicIsSentinel = matchedMeta?.basicUnit === '없음' || matchedMeta?.basicUnit === '없음 ';

        if (!isStringType && (opt.unit || (matchedMeta?.basicUnit && !basicIsSentinel) || (matchedMeta?.usableUnits && matchedMeta.usableUnits.length > 0))) {
          // 단위형: 숫자 추출 후 유효 단위 부착
          const numMatch = opt.value.match(/(\d+(?:\.\d+)?)/);
          const numStr = numMatch ? numMatch[1] : '1';

          // usableUnits이 진짜 유효 단위 목록 — basicUnit은 usableUnits에 포함된 경우만 유효
          const usable = matchedMeta?.usableUnits || [];
          const basic = matchedMeta?.basicUnit || '';
          const basicIsValid = basic && !basicIsSentinel && usable.includes(basic);

          let unit = '';
          // 0순위: 단위가 허용 목록에 없지만 환산 가능한 경우(g↔kg, ml↔L) — 숫자를 바꿔 허용 단위로 맞춘다.
          //   예전엔 아래 3순위로 떨어져 숫자는 그대로, 단위만 usable[0] 이 붙었다 → "1000g" 이 "1000kg" 가 될 수 있었다.
          let numOut = numStr;
          const conv = opt.unit && !usable.includes(opt.unit) ? convertToUsableUnit(Number(numStr), opt.unit, usable) : null;
          if (conv) {
            unit = conv.unit;
            numOut = conv.value;
          } else if (opt.unit && usable.includes(opt.unit)) {
            // 1순위: 추출된 단위가 usableUnits에 있으면 그대로 사용
            unit = opt.unit;
          } else if (opt.unit && basicIsValid && opt.unit === basic) {
            // 2순위: 추출된 단위 = basicUnit이고 basicUnit이 유효하면 사용
            unit = basic;
          } else if (usable.length > 0) {
            // 3순위: usableUnits 첫 번째 사용 (가장 안전)
            unit = usable[0];
          } else if (basic && !basicIsSentinel) {
            // 4순위: usableUnits 없으면 basicUnit 사용 (레거시 카테고리, sentinel 제외)
            unit = basic;
          } else if (opt.unit) {
            // 5순위: API 메타에 단위 정보 전혀 없으면 로컬 JSON 단위 사용
            unit = opt.unit;
          }

          attrValue = unit ? `${numOut}${unit}` : numOut;
        } else {
          // STRING dataType 또는 단위 정보 없음 → 추출값 그대로 (자유 텍스트)
          attrValue = opt.value;
        }

        // 이미 metaAttributes에 존재하면 → 폴백값을 추출값으로 교체
        // 0차: 학습된 alias 우선 (DB 에 누적된 buyOption ↔ 쿠팡 attribute 매핑)
        let existingIdx = -1;
        const aliases = params.attributeAliases || [];
        if (aliases.length > 0) {
          const aliasMatch = aliases.find(a =>
            a.buyOptionName === opt.name
            && (a.buyOptionUnit || '') === (opt.unit || ''),
          ) || aliases.find(a => a.buyOptionName === opt.name);
          if (aliasMatch) {
            existingIdx = metaAttributes.findIndex(a => a.attributeTypeName === aliasMatch.attributeTypeName);
            if (existingIdx >= 0) {
              console.log(`[payload-builder] buyOption alias 매칭: "${opt.name}" → API명 "${aliasMatch.attributeTypeName}"`);
            }
          }
        }
        // 1차: 정확히 일치
        if (existingIdx < 0) {
          existingIdx = metaAttributes.findIndex(a => a.attributeTypeName === opt.name);
        }
        // 2차: 정규화 매칭 (택1 제거, 공백 정리, 수량↔총 수량 등)
        if (existingIdx < 0) {
          const normalizedOpt = normalizeAttrName(opt.name);
          existingIdx = metaAttributes.findIndex(a => normalizeAttrName(a.attributeTypeName) === normalizedOpt);
          if (existingIdx >= 0) {
            console.log(`[payload-builder] buyOption 이름 정규화 매칭: "${opt.name}" → API명 "${metaAttributes[existingIdx].attributeTypeName}"`);
          }
        }
        // 3차: 단위 기반 fallback — 쿠팡 라이브 API 가 우리 로컬 buyOption 이름과 다른 이름을 쓸 때 (예: "개당 중량" vs "내용량(g)")
        // 같은 단위(g/ml/개) NUMBER 속성에 매칭. 단위가 unique 한 buyOption(중량/용량/수량)에서 가장 흔한 mismatch 복구.
        if (existingIdx < 0 && opt.unit) {
          const targetUnit = opt.unit;
          const candidateMeta = attributeMeta?.find(m =>
            m.dataType === 'NUMBER'
            && m.exposed === 'EXPOSED'
            && (m.basicUnit === targetUnit || (m.usableUnits || []).includes(targetUnit))
            && !extractedAttrNames.has(m.attributeTypeName), // 다른 buyOption 이 이미 차지한 attr 제외
          );
          if (candidateMeta) {
            existingIdx = metaAttributes.findIndex(a => a.attributeTypeName === candidateMeta.attributeTypeName);
            if (existingIdx >= 0) {
              console.log(`[payload-builder] buyOption 단위 매칭 fallback: "${opt.name}" (${opt.unit}) → API명 "${candidateMeta.attributeTypeName}"`);
            }
          }
        }
        // 4차: suffix 매칭 — 로컬 generic 명("사이즈")이 라이브 specific 명("패션의류/잡화 사이즈")의 마지막 토큰일 때.
        // 안전 가드: EXACTLY 1개의 EXPOSED 후보가 끝부분이 일치하고, 아직 다른 buyOption 이 차지하지 않은 경우만.
        // (다중 매칭이면 ambiguous → skip 하여 buildAttributes 폴백에 맡김)
        if (existingIdx < 0) {
          const optNameNorm = normalizeAttrName(opt.name);
          const suffixCandidates = (attributeMeta || []).filter(m =>
            m.exposed === 'EXPOSED'
            && !extractedAttrNames.has(m.attributeTypeName)
            && normalizeAttrName(m.attributeTypeName).endsWith(' ' + optNameNorm)
          );
          if (suffixCandidates.length === 1) {
            existingIdx = metaAttributes.findIndex(a => a.attributeTypeName === suffixCandidates[0].attributeTypeName);
            if (existingIdx >= 0) {
              console.log(`[payload-builder] buyOption suffix 매칭: "${opt.name}" → API명 "${suffixCandidates[0].attributeTypeName}"`);
            }
          }
        }

        if (existingIdx >= 0) {
          const oldVal = metaAttributes[existingIdx].attributeValueName;
          // ★ 추출기가 "상세페이지 참조" 를 돌려준 건 값을 못 찾았다는 뜻이지 답이 아니다.
          //   이미 들어있는 **실제 값**(사용자가 검수 화면에서 직접 입력한 값, ENUM 선택값)을
          //   그 폴백으로 덮으면 안 된다 — 실측: 사용자가 주원료에 "소고기" 를 넣어도
          //   추출기 폴백이 덮어써서 등록이 계속 막혔다(검증 단계 수동입력이 무용지물).
          if (isPlaceholderOptionValue(attrValue) && !isPlaceholderOptionValue(oldVal)) {
            console.log(`[payload-builder] buyOption "${metaAttributes[existingIdx].attributeTypeName}": 추출값이 폴백("${attrValue}") → 기존 실제값 "${oldVal}" 유지`);
            extractedAttrNames.add(metaAttributes[existingIdx].attributeTypeName);
            continue;
          }
          if (oldVal !== attrValue) {
            console.log(`[payload-builder] buyOption "${metaAttributes[existingIdx].attributeTypeName}": 폴백 "${oldVal}" → 추출값 "${attrValue}" 교체`);
          }
          metaAttributes[existingIdx].attributeValueName = attrValue;
          extractedAttrNames.add(metaAttributes[existingIdx].attributeTypeName);
        } else {
          console.warn(`[payload-builder] buyOption "${opt.name}" → 라이브 API attributeMeta에 매칭 안됨 → 건너뜀`);
        }
      }
    }

    // ⚠️ 택1(choose1) 그룹 처리: 같은 groupNumber의 EXPOSED 속성 중 하나만 남김
    // 쿠팡 에러: "카테고리는 최대 3개까지 옵션생성이 가능합니다"
    // 예: 개당 캡슐/정, 개당 중량, 개당 용량 (groupNumber="1") → 추출된 하나만 전송
    if (attributeMeta && attributeMeta.length > 0) {
      // groupNumber별 EXPOSED 속성 그룹 만들기
      const exposedGroups = new Map<string, string[]>(); // groupNumber → attributeTypeName[]
      for (const meta of attributeMeta) {
        if (meta.exposed === 'EXPOSED' && meta.groupNumber && meta.groupNumber !== 'NONE') {
          const group = exposedGroups.get(meta.groupNumber) || [];
          group.push(meta.attributeTypeName);
          exposedGroups.set(meta.groupNumber, group);
        }
      }

      // 각 그룹에서 추출값이 있는 하나만 남기고 나머지 제거
      for (const [groupNum, members] of exposedGroups) {
        if (members.length <= 1) continue; // 택1이 아닌 단일 그룹

        // 추출값이 있는 멤버 찾기
        const extracted = members.filter(name => extractedAttrNames.has(name));
        const keepName = extracted.length > 0 ? extracted[0] : members[0]; // 없으면 첫 번째 유지

        // 나머지 제거
        const removeNames = new Set(members.filter(name => name !== keepName));
        if (removeNames.size > 0) {
          console.log(`[payload-builder] 택1그룹 ${groupNum}: "${keepName}" 유지, ${[...removeNames].map(n => `"${n}"`).join(',')} 제거`);
          for (let i = metaAttributes.length - 1; i >= 0; i--) {
            if (removeNames.has(metaAttributes[i].attributeTypeName)) {
              metaAttributes.splice(i, 1);
            }
          }
        }
      }
    }

    // ⚠️ 자유 텍스트 필수 구매옵션에 "상세페이지 참조" 가 남아 있으면 쿠팡이 전량 거부한다.
    //   구매옵션 값은 구매자에게 보이는 **옵션명**이라 참조형 문구를 받지 않는다(실측):
    //     "유효하지 않은 구매 옵션 값이 존재합니다. [attrs=사료/간식 주원료="상세페이지 참조", ...]"
    //   실제 값을 3단계로 찾는다:
    //     1) 쿠팡 고시(filledNotices) 의 같은 뜻 필드
    //     2) 원본 공급처 고시 원문(sourceNoticeValues) — 쿠팡 고시에 칸이 없는 항목이 여기 있다.
    //        사료(110824) 고시는 "기타 재화" 라 원재료 칸이 아예 없다(실측).
    //     3) 상품명/상세 텍스트의 키워드 (상품명에 실제로 적힌 단어만)
    //   그래도 못 찾으면 값을 지어내지 않고 차단 — 어차피 쿠팡이 거부하므로, 검증 단계로
    //   돌려 사용자가 직접 입력하게 하는 편이 "원인 모를 API 오류" 보다 낫다.
    if (attributeMeta && attributeMeta.length > 0) {
      const noticeFields: NoticeField[] = (filledNotices || []).flatMap((nc) =>
        (nc.noticeCategoryDetailName || []).map((d) => ({
          name: d.noticeCategoryDetailName,
          value: d.content,
        })),
      );
      const sourceFields: NoticeField[] = Object.entries(sourceNoticeValues || {})
        .map(([name, value]) => ({ name, value: String(value ?? '') }));
      const searchTexts = [effectiveDisplayName, rawName, product.productJson.description];
      const unresolved: string[] = [];
      for (const a of metaAttributes) {
        const meta = attributeMeta.find((m) => m.attributeTypeName === a.attributeTypeName);
        if (!meta || !isFreeTextBuyOption(meta)) continue;
        if (!isPlaceholderOptionValue(a.attributeValueName)) continue;
        const fromNotice = resolveBuyOptionFromNotice(a.attributeTypeName, noticeFields);
        const fromSource = fromNotice || resolveBuyOptionFromNotice(a.attributeTypeName, sourceFields);
        const resolved = fromSource || resolveBuyOptionFromText(a.attributeTypeName, searchTexts);
        if (resolved) {
          const via = fromNotice ? '쿠팡고시' : fromSource ? '원본고시' : '상품명';
          console.log(`[payload-builder] 구매옵션 "${a.attributeTypeName}": 폴백 "${a.attributeValueName}" → ${via} "${resolved}" 대체`);
          a.attributeValueName = resolved;
        } else {
          unresolved.push(a.attributeTypeName);
        }
      }
      if (unresolved.length > 0) {
        throw new UnresolvedBuyOptionError(unresolved, categoryCode);
      }
    }

    return [...metaAttributes];
  };
  // 옵션별 값이 있는 멀티옵션 상품은 대표 1벌을 계산하지 않는다(대표 상품명에 중량이 없으면 거기서 막혀 버린다).
  const variantsCarryOptions = !!optionVariants && optionVariants.length > 0 && optionVariants.every((v) => v.buyOptions && v.buyOptions.length > 0);
  const attributes = variantsCarryOptions ? [] : computeAttributes(extractedBuyOptions);
  // 디버깅: 최종 attributes 로깅 (구매옵션 에러 추적)
  const exposedLog = attributeMeta?.filter(m => m.exposed === 'EXPOSED').map(m => m.attributeTypeName) || [];
  console.log(`[payload-builder] attributes (${attributes.length}개, EXPOSED=${exposedLog.length}→${attributes.filter(a => exposedLog.includes(a.attributeTypeName)).length}): ${attributes.map(a => `${a.attributeTypeName}="${a.attributeValueName}"`).join(' | ')}`);

  // ---- 6. KC인증 ----
  const certificationList = certifications && certifications.length > 0
    ? certifications.map((cert) => ({
        certificationType: cert.certificationType,
        certificationCode: cert.certificationCode || '',
        ...(cert.certificationOrganization
          ? { certificationOrganization: cert.certificationOrganization }
          : {}),
      }))
    : [];

  // ---- 7. unitCount (총 수량: perCount × count) ----
  // 쿠팡의 unitCount는 "묶음 내 총 수량"
  // 예: "80매 x 10팩" → 800, "3개세트" → 3
  let unitCount = 1;
  if (params.totalUnitCount && params.totalUnitCount > 0) {
    // option-extractor에서 정확히 계산된 값 우선 사용
    unitCount = params.totalUnitCount;
  } else if (extractedBuyOptions) {
    const countOpt = extractedBuyOptions.find(
      (o) => o.name === '수량' || o.name.includes('수량'),
    );
    if (countOpt) {
      const parsed = parseInt(countOpt.value, 10);
      if (!isNaN(parsed) && parsed > 0) unitCount = parsed;
    }
  }

  // 건기식 안전장치: unitCount 낮으면 단가 초과로 노출제한 위험
  // 원본 상품명에서 정/캡슐 수 × 수량을 재추출 시도
  if (unitCount <= 1 && rawName) {
    // 1차: 정/캡슐 등 정제형 단위 (포 제외 — 포는 포장단위)
    const tabletMatch = rawName.match(/(\d+)\s*(정|캡슐|알|타블렛|소프트젤|매|장|ml|mL|g)/);
    if (tabletMatch) {
      const tabletNum = parseInt(tabletMatch[1], 10);
      // 수량 추출: "N개/통/팩/박스" (개입/개월 제외)
      const countMatch = rawName.match(/(\d+)\s*(개(?!입|월)|팩|세트|박스|봉|병|통|EA|ea)/i);
      const packageCount = countMatch ? parseInt(countMatch[1], 10) : 1;
      const total = tabletNum * packageCount;
      if (total > 1) {
        console.warn(`[payload-builder] ⚠️ unitCount=${unitCount} → 재추출 ${tabletNum}×${packageCount}=${total} 적용 | "${rawName}"`);
        unitCount = total;
      }
    }
    // 2차: 포(sachet/스틱) — 수량과 곱하지 않음 (포장단위이므로)
    if (unitCount <= 1) {
      const sachetMatch = rawName.match(/(\d+)\s*포(?!기|인)/);
      if (sachetMatch) {
        const sachetNum = parseInt(sachetMatch[1], 10);
        if (sachetNum > 1) {
          console.warn(`[payload-builder] ⚠️ unitCount=${unitCount} → 포(sachet) 재추출 ${sachetNum} 적용 | "${rawName}"`);
          unitCount = sachetNum;
        }
      }
    }
    // 개월분 기반 추정: "2개월 1캡슐" → 1×1=1이지만 2×30=60이 맞음
    if (unitCount <= 1) {
      const monthMatch = rawName.match(/(\d+)\s*개월/);
      if (monthMatch) {
        const months = parseInt(monthMatch[1], 10);
        if (months >= 1 && months <= 24) {
          const estimated = months * 30;
          console.warn(`[payload-builder] ⚠️ unitCount=${unitCount} → 개월분 추정 ${months}개월×30=${estimated} 적용 | "${rawName}"`);
          unitCount = estimated;
        }
      }
    }
  }
  // 건기식 카테고리에서 unitCount=1 경고 (단위가격 = 판매가 전체 → 노출제한 위험)
  if (unitCount === 1 && categoryPath && /건강식품|건강기능|영양제|비타민|오메가|유산균|프로바이오틱/.test(categoryPath)) {
    const unitPrice = sellingPrice / unitCount;
    console.error(`[payload-builder] 🚨 건기식 unitCount=1 경고! 단위가격=${unitPrice.toLocaleString()}원 (판매가=${sellingPrice.toLocaleString()}원) → 노출제한 위험 | "${rawName}"`);
  }

  // ---- 7-b. 검색어(searchTags) ----
  // 쿠팡 검색은 카테고리·상품명·구매옵션·검색어(태그) 네 필드의 단어를 조합해 결과를 만든다.
  // 앞의 셋은 자동으로 태그가 되지만, searchTags 는 "상품명에 못 넣은 검색어"를 추가로
  // 인식시키는 유일한 수단이다(최대 20개). ⚠️ 지금까지 이 필드를 아예 안 보내고 있었다.
  const searchTags = buildSearchTags({
    productName,
    categoryPath,
    brand: resolvedBrand,
    sourceName: rawName,
    candidates: [
      ...(searchTagsOverride || []),                                 // 검수 화면에서 확정(연관검색어)
      ...(seoKeywords || []),                                        // 생성기 키워드
      ...(product.productJson.tags || []),                           // 소싱 태그
    ],
    // ⚠️ 구매옵션값은 **후보가 아니라 제외 대상**이다. 쿠팡 검색은 카테고리·상품명·구매옵션·
    //    검색어 네 필드를 함께 보므로, 옵션에 이미 있는 말을 태그로 또 쓰면 20칸 중 하나를
    //    버리는 셈이 된다(예전엔 옵션값을 후보로 넣고 있었다).
    alreadySearchable: (extractedBuyOptions || []).map((o) => String(o.value || '')),
  });
  console.log(`[payload-builder] 검색어 태그 ${searchTags.length}/20개: ${searchTags.join(', ')}`);
  if (searchTags.length < 20) {
    // 20칸을 못 채웠다는 건 후보가 규칙에 다 걸렸다는 뜻이다 — 조용히 넘기면 원인을 못 찾는다.
    console.warn(`[payload-builder] ⚠️ 검색어 태그 ${searchTags.length}개 — 20칸을 못 채웠습니다 "${rawName}"`);
  }

  // ---- 8. itemName에 구매옵션 반영 ----
  let baseItemName = productName;
  if (extractedBuyOptions && extractedBuyOptions.length > 0) {
    const optParts: string[] = [];
    for (const opt of extractedBuyOptions) {
      if (opt.name === '수량' || opt.name === '총 수량') continue;
      if (opt.unit) {
        // 단위형: 숫자가 있을 때만 "숫자+단위" 포맷으로 itemName에 추가
        if (/\d/.test(opt.value)) {
          const numMatch = opt.value.match(/(\d+(?:\.\d+)?)/);
          if (numMatch) optParts.push(`${numMatch[1]}${opt.unit}`);
        }
      } else if (opt.name.includes('색상') || opt.name.includes('사이즈')) {
        optParts.push(opt.value);
      }
    }
    if (optParts.length > 0) {
      const optStr = optParts.join(', ');
      baseItemName = `${productName} (${optStr})`;
      if (baseItemName.length > 100) baseItemName = baseItemName.slice(0, 100);
    }
  }

  // ---- 9. 바코드 처리 ----
  // 상품 차별화 모드: 셀러별 고유 EAN-13 생성 (기존 상품과 다른 바코드)
  const resolvedBarcode = preventionSeed
    ? generateEAN13(preventionSeed, product.productCode)
    : (barcode || (product.productJson as Record<string, unknown>).barcode as string || '');
  const hasBarcode = !!resolvedBarcode;

  // ---- 10. 할인가 (originalPrice > salePrice면 할인 태그 표시) ----
  if (originalPrice && originalPrice > 0 && originalPrice < sellingPrice) {
    console.warn(`[payload-builder] originalPrice(${originalPrice}) < sellingPrice(${sellingPrice}): 쿠팡에서 할인 태그가 표시되지 않습니다. originalPrice를 sellingPrice로 대체합니다.`);
  }
  const resolvedOriginalPrice = originalPrice && originalPrice > sellingPrice
    ? originalPrice
    : sellingPrice;

  // ---- 11. sellerProductItemList 조립 ----
  let sellerProductItemList: Record<string, unknown>[];

  if (optionVariants && optionVariants.length > 0) {
    // 멀티옵션 상품: 각 변형별 별도 item
    sellerProductItemList = optionVariants.map((variant, idx) => {
      // 상품 차별화: 멀티옵션 바코드도 고유 EAN-13 생성
      const variantBarcode = preventionSeed
        ? generateEAN13(preventionSeed, `${product.productCode}_${idx}`)
        : (variant.barcode || '');
      const variantImages = variant.mainImageUrls
        ? variant.mainImageUrls.slice(0, 10).map((url, i) => ({
            imageOrder: i,
            imageType: i === 0 ? 'REPRESENTATION' : 'DETAIL',
            cdnPath: url,
            vendorPath: url,
          }))
        : images;

      return {
        itemName: (variant.optionName || '').slice(0, 100),
        originalPrice: round10(variant.originalPrice ?? variant.salePrice),
        salePrice: round10(variant.salePrice),
        maximumBuyCount: variant.stock ?? stock,
        maximumBuyForPerson,
        maximumBuyForPersonPeriod: 1,
        outboundShippingTimeDay,
        unitCount: variant.unitCount && variant.unitCount > 0 ? variant.unitCount : unitCount,
        adultOnly,
        taxType,
        parallelImported,
        overseasPurchased,
        pccNeeded: String(pccNeeded),  // 스펙: 문자열 "true"/"false"
        externalVendorSku: variant.sku || `${uniqueProductCode}_${idx + 1}`,
        searchTags,
        barcode: variantBarcode,
        emptyBarcode: !variantBarcode,
        ...((!variantBarcode) ? { emptyBarcodeReason: '상품확인불가_바코드없음사유' } : {}),
        certifications: certificationList.length > 0
          ? certificationList
          : [{ certificationType: 'NOT_REQUIRED', certificationCode: '' }],
        images: variantImages,
        // notices: API 메타 있을 때만 전송, 없으면 키 생략 (잘못된 카테고리 전송 방지)
        notices: hasNotices ? flattenNotices(noticeCategories) : [],
        attributes: variant.buyOptions && variant.buyOptions.length > 0 ? computeAttributes(variant.buyOptions) : attributes,
        contents,
      };
    });
  } else {
    // 단일 옵션 상품
    sellerProductItemList = [{
      itemName: baseItemName,
      originalPrice: round10(resolvedOriginalPrice),
      salePrice: round10(sellingPrice),
      maximumBuyCount: stock,
      maximumBuyForPerson,
      maximumBuyForPersonPeriod: 1,
      outboundShippingTimeDay,
      unitCount,
      adultOnly,
      taxType,
      parallelImported,
      overseasPurchased,
      pccNeeded: String(pccNeeded),  // 쿠팡: 문자열 "true"/"false"
      externalVendorSku: uniqueProductCode,
      searchTags,
      barcode: resolvedBarcode,
      emptyBarcode: !hasBarcode,
      ...((!hasBarcode) ? { emptyBarcodeReason: '상품확인불가_바코드없음사유' } : {}),
      certifications: certificationList.length > 0
        ? certificationList
        : [{ certificationType: 'NOT_REQUIRED', certificationCode: '' }],
      images,
      // notices: API 메타 있을 때만 전송, 없으면 키 생략
      notices: hasNotices ? flattenNotices(noticeCategories) : [],
      attributes,
      contents,
    }];
  }

  // ---- 12. 전체 페이로드 조립 ----
  // 쿠팡 OpenAPI v2 seller-products 공식 스펙에 맞춤
  const payload: Record<string, unknown> = {
    displayCategoryCode: Number(categoryCode) || 0,
    sellerProductName: resolvedSellerName,
    vendorId,
    saleStartedAt: formatCoupangDateTime(new Date()),
    saleEndedAt: '2099-01-01T23:59:59',
    displayProductName: productName,
    // brand: 빈값(무브랜드)이면 필드 생략 → "브랜드 ID 필요" 에러 회피.
    //  brandId 는 자동해석(enrolled) 통과 시에만 전송.
    ...(resolvedBrand ? { brand: resolvedBrand } : {}),
    ...(brandId ? { brandId } : {}),
    generalProductName: extractGeneralProductName(categoryPath, productName),
    productGroup: '',
    deliveryMethod: 'SEQUENCIAL',
    deliveryCompanyCode: deliveryInfo.deliveryCompanyCode,
    deliveryChargeType: deliveryInfo.deliveryChargeType,
    deliveryCharge: deliveryInfo.deliveryCharge,
    freeShipOverAmount: deliveryInfo.deliveryChargeType === 'CONDITIONAL_FREE'
      ? (deliveryInfo.freeShipOverAmount || 0)
      : 0,
    deliveryChargeOnReturn: deliveryInfo.deliveryChargeOnReturn,
    remoteAreaDeliverable: 'Y',
    unionDeliveryType: 'NOT_UNION_DELIVERY',
    outboundShippingPlaceCode: Number(deliveryInfo.outboundShippingPlaceCode) || 0,  // 스펙: Number 타입

    returnCenterCode: returnInfo.returnCenterCode,
    returnChargeName: returnInfo.returnChargeName || '반품지',
    companyContactNumber: returnInfo.companyContactNumber || '010-0000-0000',
    returnCharge: returnInfo.returnCharge,
    returnZipCode: returnInfo.returnZipCode || '06159',
    returnAddress: returnInfo.returnAddress || '서울특별시 강남구',
    returnAddressDetail: returnInfo.returnAddressDetail || '상세주소',
    // vendorUserId는 Wing ID — vendorId와 다른 값이므로 별도 전달 시에만 설정
    // batch/route.ts에서 wingUserId가 있을 때 payload에 직접 주입함
    ...(vendorUserId ? { vendorUserId } : {}),

    requested: true,  // 자동 판매승인 요청

    // 쿠팡 스펙 필드명: "items" (sellerProductItemList가 아님!)
    items: sellerProductItemList,

    extraInfoMessage: '',
    manufacture: resolvedManufacturer,
  };

  return payload;
}

// ---- 헬퍼 함수들 ----

/**
 * 쿠팡 notices 포맷: 중첩 구조 → flat 배열 변환
 * 입력: [{ noticeCategoryName, noticeCategoryDetailName: [{ noticeCategoryDetailName, content }] }]
 * 출력: [{ noticeCategoryName, noticeCategoryDetailName, content }, ...]
 */
function flattenNotices(
  categories: FilledNoticeCategory[],
): { noticeCategoryName: string; noticeCategoryDetailName: string; content: string }[] {
  const flat: { noticeCategoryName: string; noticeCategoryDetailName: string; content: string }[] = [];
  for (const cat of categories) {
    for (const detail of cat.noticeCategoryDetailName) {
      flat.push({
        noticeCategoryName: cat.noticeCategoryName,
        noticeCategoryDetailName: detail.noticeCategoryDetailName,
        content: detail.content || '상세페이지 참조',
      });
    }
  }
  return flat;
}

/** 쿠팡 API 날짜 포맷: yyyy-MM-ddTHH:mm:ss (밀리초/타임존 없음) */
function formatCoupangDateTime(date: Date): string {
  const y = date.getFullYear();
  const M = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const H = String(date.getHours()).padStart(2, '0');
  const m = String(date.getMinutes()).padStart(2, '0');
  const s = String(date.getSeconds()).padStart(2, '0');
  return `${y}-${M}-${d}T${H}:${m}:${s}`;
}

/**
 * 카테고리 경로에서 generalProductName(상품군) 추출
 * 예: "뷰티>스킨>크림>넥크림" → "넥크림"
 * categoryPath가 없으면 상품명 사용
 */
function extractGeneralProductName(categoryPath?: string, fallbackName?: string): string {
  if (categoryPath) {
    const leafName = categoryPath.split('>').pop()?.trim();
    if (leafName) return leafName.slice(0, 100);
  }
  return (fallbackName || '상품').slice(0, 100);
}

function buildSimpleDetailHtml(imageUrls: string[], productName: string): string {
  if (imageUrls.length === 0) return '';
  const safeName = escHtml(productName);
  const imgTags = imageUrls
    .map(
      (url, i) =>
        `<img src="${escHtml(url)}" alt="${safeName} 상세 ${i + 1}" style="width:100%;display:block;" />`,
    )
    .join('\n');
  return `<div style="width:100%;max-width:860px;margin:0 auto;">\n${imgTags}\n</div>`;
}

/**
 * 카테고리 속성 빌드
 *
 * items[].attributes는 구매옵션(exposed=EXPOSED)을 위한 필드.
 * non-EXPOSED 검색속성은 포함하지 않음 — 넣으면 NUMBER에 텍스트 폴백이 들어가
 * "유효하지 않은 구매 옵션 값 혹은 단위" 에러 발생.
 *
 * exposed 정보가 없는 경우(이전 캐시) → 기존 로직으로 폴백.
 */
function buildAttributes(
  meta?: AttributeMeta[],
  values?: Record<string, string>,
): { attributeTypeName: string; attributeValueName: string }[] {
  if (!meta || meta.length === 0) return [];

  // exposed 정보가 있으면 EXPOSED 속성만 포함 (구매옵션만)
  const hasExposedInfo = meta.some(a => a.exposed);

  const attrs: { attributeTypeName: string; attributeValueName: string }[] = [];
  for (const attr of meta) {
    if (!attr.required) continue;

    // EXPOSED 속성만 포함 (non-EXPOSED 검색속성은 제외)
    if (hasExposedInfo && attr.exposed !== 'EXPOSED') continue;

    const userValue = values?.[attr.attributeTypeName];
    const allowedValues = attr.attributeValues?.map((v) => v.attributeValueName) || [];

    if (userValue) {
      // ENUM 타입: 사용자 값이 허용목록에 있는지 검증
      if (allowedValues.length > 0 && !allowedValues.includes(userValue)) {
        console.warn(`[payload-builder] 속성 "${attr.attributeTypeName}" 값 "${userValue}"이 ENUM 허용목록에 없음 → "${allowedValues[0]}" 폴백`);
        attrs.push({
          attributeTypeName: attr.attributeTypeName,
          attributeValueName: allowedValues[0],
        });
      } else {
        attrs.push({
          attributeTypeName: attr.attributeTypeName,
          attributeValueName: userValue,
        });
      }
    } else if (allowedValues.length > 0) {
      // 선택형 필수: 첫 번째 선택지로 폴백
      attrs.push({
        attributeTypeName: attr.attributeTypeName,
        attributeValueName: allowedValues[0],
      });
    } else if (attr.dataType === 'NUMBER') {
      // NUMBER 타입: "숫자+단위" 폴백 (쿠팡 공식 스펙)
      // ⚠️ 단위는 반드시 usableUnits에 포함되어야 함!
      //    basicUnit이 usableUnits에 없으면 사용 불가 (예: "개당 캡슐/정" basicUnit="개" usableUnits=["정","회분"])
      const usable = attr.usableUnits || [];
      const basic = attr.basicUnit || '';
      const unit = (usable.length > 0)
        ? (usable.includes(basic) ? basic : usable[0])  // usableUnits 기준으로 선택
        : basic;  // usableUnits 없으면 basicUnit 폴백
      attrs.push({
        attributeTypeName: attr.attributeTypeName,
        attributeValueName: unit ? `1${unit}` : '1',
      });
    } else if (attr.dataType === 'TEXT' || attr.dataType === 'STRING') {
      attrs.push({
        attributeTypeName: attr.attributeTypeName,
        attributeValueName: getAttributeFallback(attr.attributeTypeName),
      });
    }
  }
  return attrs;
}

/**
 * 속성명 정규화 — 로컬 캐시명과 라이브 API명의 미세 차이를 흡수
 * 예: "개당 캡슐/정(택1)" → "개당 캡슐/정"
 *     "총 수량" → "수량"
 *     " 수량 " → "수량"
 */
function normalizeAttrName(name: string): string {
  let n = name
    .replace(/\(택\d+\)\s*/g, '')   // "(택1)" 등 제거
    .replace(/\s+/g, ' ')            // 다중 공백 정리
    .trim();
  // "총 수량" ↔ "수량" 동의어
  if (n === '총 수량') n = '수량';
  return n;
}

/** 구매옵션(단위형) 속성명인지 판별 — 이 속성에 텍스트 폴백을 넣으면 API 에러 */
function isBuyOptionName(attrName: string): boolean {
  const n = attrName.toLowerCase();
  return n.includes('개당') || n === '수량' || n === '총 수량' || n === '용량' || n === '중량'
    || n.includes('캡슐') || n.includes('정(') || n.includes('길이')
    || n.includes('가로') || n.includes('세로') || n.includes('신발');
}

/** TEXT/NUMBER형 필수 속성의 안전한 기본값 */
function getAttributeFallback(attrName: string): string {
  const n = attrName.toLowerCase();
  if (n.includes('원산지') || n.includes('제조국')) return '상세페이지 참조';
  if (n.includes('브랜드')) return '자체브랜드';
  if (n.includes('모델') || n.includes('품번')) return '자체제작';
  if (n.includes('소재') || n.includes('재질')) return '상세페이지 참조';
  if (n.includes('무게') || n.includes('중량')) return '상세페이지 참조';
  if (n.includes('크기') || n.includes('사이즈')) return '상세페이지 참조';
  if (n.includes('색상') || n.includes('컬러')) return '상세페이지 참조';
  return '상세페이지 참조';
}


/** 단위 환산 계수(같은 차원끼리만). */
const UNIT_FACTORS: Record<string, { dim: 'w' | 'v'; f: number }> = {
  mg: { dim: 'w', f: 0.001 }, g: { dim: 'w', f: 1 }, kg: { dim: 'w', f: 1000 },
  ml: { dim: 'v', f: 1 }, mL: { dim: 'v', f: 1 }, '㎖': { dim: 'v', f: 1 },
  l: { dim: 'v', f: 1000 }, L: { dim: 'v', f: 1000 }, 'ℓ': { dim: 'v', f: 1000 },
};
/**
 * 추출 단위가 카테고리 허용 단위에 없을 때 같은 차원의 허용 단위로 환산한다. 못 하면 null.
 * (허용 단위 순서대로 시도 — 소수점이 생기지 않는 단위를 우선)
 */
export function convertToUsableUnit(n: number, from: string, usable: string[]): { value: string; unit: string } | null {
  const src = UNIT_FACTORS[from];
  if (!src || !isFinite(n)) return null;
  const base = n * src.f;
  const cands = usable.filter((u) => UNIT_FACTORS[u]?.dim === src.dim);
  if (cands.length === 0) return null;
  const fmt = (v: number) => String(Math.round(v * 1000) / 1000);
  const whole = cands.find((u) => Number.isInteger(Math.round((base / UNIT_FACTORS[u].f) * 1000) / 1000));
  const u = whole || cands[0];
  return { value: fmt(base / UNIT_FACTORS[u].f), unit: u };
}
