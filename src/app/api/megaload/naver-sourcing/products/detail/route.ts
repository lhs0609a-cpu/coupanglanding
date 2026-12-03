import { NextRequest, NextResponse } from 'next/server';
import { createClient as createSbClient } from '@supabase/supabase-js';
import { createServiceClient } from '@/lib/supabase/server';
import { pgSafe } from '@/lib/megaload/pg-safe-text';

export const maxDuration = 30;
export const dynamic = 'force-dynamic';

/** JSON 으로 max 자를 넘으면 버린다(null). 상품당 수 KB 라는 저장 전제를 지키기 위한 상한. */
function boundedJson(value: unknown, max: number): unknown {
  if (value == null || typeof value !== 'object') return null;
  try { return JSON.stringify(value).length <= max ? value : null; } catch { return null; }
}

/**
 * POST — 상세 추출 결과를 수집물에 반영한다.
 *
 * ★ 왜 쿠키가 아니라 Bearer 인가: 이 요청을 보내는 쪽은 브라우저가 아니라 **도우미**다.
 *   상세 추출은 건당 30~90초라 수십 건이면 몇 시간짜리 작업이고, 그동안 사람은 브라우저를
 *   닫거나 다른 화면에 가 있다. 저장이 "어느 탭이 열려 있었는가"에 달리면 안 된다는 걸
 *   목록 수집에서 이미 한 번 겪었다(카탈로그가 0건인 채로 남았다).
 *
 * ★ 이미지는 **URL 만** 받는다. 바이트는 서버에 두지 않는다 — 상품 1건이 원본 107MB, 줄여도
 *   7MB 다. 셀러는 등록 직전에 자기 PC 에서 CDN(pstatic)으로 직접 받으면 되고, 그 경로는
 *   로그인도 안티봇도 없다. 서버에는 상품당 수 KB 의 JSON 만 남는다.
 */
export async function POST(request: NextRequest) {
  const accessToken = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!accessToken) return NextResponse.json({ error: 'missing access token' }, { status: 401 });

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anon) return NextResponse.json({ error: 'SUPABASE_NOT_CONFIGURED' }, { status: 500 });

  const userClient = createSbClient(url, anon, {
    global: { headers: { Authorization: `Bearer ${accessToken}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: { user }, error: userErr } = await userClient.auth.getUser(accessToken);
  if (userErr || !user) return NextResponse.json({ error: 'invalid or expired session' }, { status: 401 });

  const service = await createServiceClient();
  const { data: profile } = await service.from('profiles').select('role').eq('id', user.id).single();
  const isAdmin = profile?.role === 'admin';
  let myUserId: string | null = null;
  if (!isAdmin) {
    const { data: me } = await service.from('megaload_users').select('id').eq('profile_id', user.id).maybeSingle();
    myUserId = me?.id ?? null;
    if (!myUserId) return NextResponse.json({ error: '메가로드 계정이 없습니다.' }, { status: 403 });
  }

  let body: {
    productNo?: string;
    originProductNo?: string;
    ok?: boolean;
    /** 상품 탓이 아닌 이유(중단·로그인 끊김·캡차)로 못 했다 — 실패로 치지 않고 큐에 돌려놓는다. */
    release?: boolean;
    error?: string;
    retryable?: boolean;
    blocked?: boolean;
    apiStatus?: number;
    url?: string;
    title?: string;
    price?: number;
    brand?: string;
    categoryPath?: string;
    categoryId?: string;
    options?: Array<{ optionName: string; price: number; stock: number; soldOut: boolean }>;
    /** 네이버 상품 응답의 옵션 관련 필드 원본 — options 는 조합형만 담으므로, 다른 유형은 여기에만 있다. */
    optionRaw?: unknown;
    /** 네이버 상품 응답의 가격 관련 숫자 필드 원본(판매가·할인가 등). */
    priceRaw?: unknown;
    /** false = 옵션이 있다고 표시됐는데 options 로 읽어내지 못했다. */
    optionsComplete?: boolean;
    detailText?: string;
    reviewTexts?: Array<{ text?: string; score?: number; best?: boolean }>;
    notice?: unknown;
    images?: { main?: string[]; detail?: string[]; review?: string[] };
    folderPath?: string;
  } = {};
  try { body = pgSafe(await request.json()); } catch { /* 아래에서 걸린다 */ }
  // ★ 여기서 한 번 거른다. 네이버 리뷰에 섞인 NUL·깨진 서로게이트는 Postgres 가 거부해서
  //   저장이 500 으로 나가고, 큐가 그 상품을 30분마다 영원히 되살린다(pg-safe-text.ts).

  const productNo = String(body.productNo || '').trim();
  if (!/^\d+$/.test(productNo)) return NextResponse.json({ error: '유효한 productNo 가 없습니다.' }, { status: 400 });
  if (typeof body.ok !== 'boolean') return NextResponse.json({ error: 'ok 값이 필요합니다.' }, { status: 400 });

  const { data: existing, error: lookupError } = await service.from('sh_naver_sourcing_products')
    .select('id, detail_requested_by, detail_status, detail').eq('product_no', productNo).maybeSingle();
  if (lookupError) return NextResponse.json({ error: lookupError.message }, { status: 500 });
  if (!isAdmin && (!existing || existing.detail_requested_by !== myUserId || existing.detail_status !== 'running')) {
    return NextResponse.json({ error: '본인이 요청하여 처리 중인 상품만 저장할 수 있습니다.' }, { status: 403 });
  }
  const updateProduct = async (patch: Record<string, unknown>) => {
    let q = service.from('sh_naver_sourcing_products').update(patch).eq('product_no', productNo);
    if (!isAdmin) q = q.eq('detail_requested_by', myUserId).eq('detail_status', 'running');
    const { data, error } = await q.select('id');
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    if (!data?.length) return NextResponse.json({ error: '작업 상태가 바뀌어 저장하지 못했습니다.' }, { status: 409 });
    return NextResponse.json({ ok: true, status: patch.detail_status === 'failed' ? 'failed' : 'updated' });
  };

  // ★ 상품 탓이 아니면 실패로 남기지 않는다 — 큐에 돌려놓고 다음 폴링이 다시 집는다.
  //   예전엔 워커를 끈 순간(aborted)·로그인 끊김·캡차까지 전부 failed 로 굳어 다시는 안 뽑혔다.
  if (body.ok === false && body.release === true) {
    return updateProduct({ detail_status: 'requested', detail_requested_at: new Date().toISOString() });
  }

  // 실패도 기록한다 — 안 그러면 실패한 상품을 매번 다시 시도하게 된다.
  //   몇 번째 실패인지 센다. 큐가 일정 시간 뒤 다시 집되, 이 횟수가 차면 포기한다
  //   (queue/route.ts reviveFailed 참조).
  if (body.ok === false) {
    // 횟수를 세기 전의 옛 실패 기록(attempts 없음, error 있음)은 1번 실패한 것으로 본다.
    const prevDetail = existing?.detail as { attempts?: number; error?: string } | null;
    const prev = Number.isFinite(prevDetail?.attempts) ? Number(prevDetail!.attempts) : prevDetail?.error ? 1 : 0;
    const attempts = prev + 1;
    return updateProduct({ detail_status: 'failed', detail_at: new Date().toISOString(), detail: {
      error: String(body.error || '알 수 없음').slice(0, 500),
      retryable: body.retryable === true, blocked: body.blocked === true, apiStatus: Number(body.apiStatus) || 0,
      attempts,
    } });
  }

  if (!body.title?.trim() || !Array.isArray(body.images?.main) || !body.images.main.length) {
    return NextResponse.json({ error: '상품명과 대표이미지가 필요합니다.' }, { status: 400 });
  }

  const patch: Record<string, unknown> = {
    origin_product_no: body.originProductNo || null,
    detail_status: 'done',
    detail_at: new Date().toISOString(),
    detail: {
      options: body.options ?? [],
      // 원본은 크기를 묶어 그대로 둔다 — 해석 규칙은 실제 값을 보고 서버에서 만든다.
      optionRaw: boundedJson(body.optionRaw, 80_000),
      priceRaw: boundedJson(body.priceRaw, 4_000),
      optionsComplete: body.optionsComplete !== false,
      detailText: (body.detailText || '').slice(0, 20000),
      reviewTexts: Array.isArray(body.reviewTexts) ? body.reviewTexts.filter((s) => s && typeof s.text === 'string').slice(0, 100)
        .map((s) => ({ text: s.text!.slice(0, 2000), score: Number(s.score) || 0, best: s.best === true })) : [],
      notice: body.notice ?? null,
      brand: body.brand || '',
      categoryPath: body.categoryPath || '',
      categoryId: body.categoryId || '',
    },
    images: {
      main: body.images?.main ?? [],
      detail: body.images?.detail ?? [],
      review: body.images?.review ?? [],
    },
    folder_path: body.folderPath || null,
  };
  // 상세에서 확인된 값이 목록보다 정확하다 — 있으면 갱신한다(리뷰수는 목록이 5자리로 잘려 온다).
  if (body.title) patch.title = String(body.title).slice(0, 300);
  if (Number.isFinite(Number(body.price)) && Number(body.price) > 0) patch.price = Math.round(Number(body.price));
  // ★ category_path 는 **덮어쓰지 않는다**(2026-08-20 수정).
  //   두 값은 형식도 체계도 다르다:
  //     수집 경로   '신선식품 > 과일'          ← 카탈로그 카테고리 트리의 축(이름 경로)
  //     상세 경로   '식품>농산물>과일>토마토'  ← 네이버 표준 상품분류
  //   상세를 받을 때마다 뒤엣것으로 덮어써서, **상세를 확보한 상품일수록 트리에서 사라졌다**
  //   (실측: done 5건이 전부 '미분류'로 빠졌다 — 가장 쓸모 있는 것들이 안 보였다).
  //   표준 분류는 detail.categoryPath / naver_category_id 에 그대로 남으므로 잃는 정보는 없다.
  if (body.categoryId) patch.naver_category_id = body.categoryId;

  // 목록 수집을 거치지 않고 상세부터 받은 경우도 있으므로, 없으면 새로 만든다.
  if (existing) {
    return updateProduct(patch);
  }

  const { error } = await service.from('sh_naver_sourcing_products').insert({
    product_no: productNo,
    url: body.url || '',
    title: (body.title || '').slice(0, 300) || productNo,
    price: Number.isFinite(Number(body.price)) ? Math.round(Number(body.price)) : 0,
    ...patch,
  });
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ ok: true, status: 'inserted' });
}
