import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { kstDay, kstMonthStr } from '@/lib/payments/billing-constants';
import { buildCostBreakdown, calculateDeposit, calculateNetProfit, totalCosts } from '@/lib/calculations/deposit';
import { calculatePromoVat } from '@/lib/payments/fee-promo';
import { createNotification } from '@/lib/utils/notifications';
import { logSystemError } from '@/lib/utils/system-log';
import { isEligibleForMonth, getPreviousMonth } from '@/lib/utils/settlement';

export const maxDuration = 30;


/**
 * GET /api/cron/monthly-report-auto-create
 * vercel.json 스케줄: "0 18 * * *" 매일 UTC 18:00 = KST 03:00.
 * KST 기준 오늘이 1일일 때만 실제 작업 수행, 그 외는 no-op.
 *
 * 동작:
 *  1) 모든 활성 PT 사용자 순회 (signed 계약, is_test_account=false)
 *  2) 직전 달(KST yearMonth - 1) 의 monthly_reports row 가 이미 있으면 skip
 *  3) api_revenue_snapshots 에 그 달 데이터가 있으면 row 자동 생성:
 *     - reported_revenue = total_sales
 *     - costs = 기본 cost rate (광고비=0 가정 — PT생이 후속 수정 가능)
 *     - fee_payment_status = 'awaiting_payment' (즉시 청구 대상)
 *     - fee_payment_deadline = 익월 3일
 *     - input_source = 'api_auto'
 *  4) 데이터 없으면 row 생성 안 함 + 별도 알림 (사용자 직접 보고 안내)
 *  5) 사용자에게 "광고비 입력 기회" 알림 발송 (3일 청구 전까지)
 *
 * 안전:
 *  - monthly_reports (pt_user_id, year_month) UNIQUE 가 있어 중복 insert 시 skip
 *  - 정책: 광고비는 API 에서 못 가져오므로 PT생 미입력 시 0 가정.
 *    PT생이 손해 보더라도 우리는 청구를 진행해야 함 (확정 대기 중 영원히 청구 안 되는 버그 방지).
 *    PT생이 매월 3일 03:00 청구 전에 광고비 입력하면 그 값으로 청구됨.
 */

function previousYearMonth(now: Date): string {
  const kst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  const y = kst.getUTCFullYear();
  const m = kst.getUTCMonth(); // 0-indexed, 직전 달은 m-1
  // m=0 (Jan) 이면 직전은 (y-1, 12)
  const prevMonth = m === 0 ? 12 : m;
  const prevYear = m === 0 ? y - 1 : y;
  return `${prevYear}-${String(prevMonth).padStart(2, '0')}`;
}

function feePaymentDeadlineISO(targetYearMonth: string): string {
  const [y, m] = targetYearMonth.split('-').map(Number);
  // targetYearMonth='2026-04' → 익월(2026-05) 3일 23:59:59 KST
  // KST → UTC 변환: KST 23:59:59 = UTC 14:59:59
  const nextMonth = m === 12 ? 1 : m + 1;
  const nextYear = m === 12 ? y + 1 : y;
  const utc = new Date(Date.UTC(nextYear, nextMonth - 1, 3, 14, 59, 59));
  return utc.toISOString();
}

export async function GET(request: NextRequest) {
  const authHeader = request.headers.get('authorization');
  if (authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const serviceClient = await createServiceClient();
  const now = new Date();
  const todayDay = kstDay(now);
  const currentMonth = kstMonthStr(now);
  // 방법1(정산 확정분만 청구): 매출 인식 대상을 전월(M-1)이 아니라 전전월(M-2)로.
  //   쿠팡 정산이 ~15일 지연돼 전월은 청구일(당월 3일)에 미확정 → 과다청구 원인이었음.
  //   전전월은 정산이 사실상 100% 확정(net, 반품·취소 반영)돼 과다청구가 구조적으로 불가능.
  const billingAnchorMonth = previousYearMonth(now);          // M-1 — 마감일 계산 기준(익월=당월 3일)
  const targetMonth = getPreviousMonth(billingAnchorMonth);   // M-2 — 정산 확정된 매출 인식월

  // KST 기준 매월 1일에만 실행
  if (todayDay !== 1) {
    return NextResponse.json({
      success: true,
      message: `오늘은 자동 생성일이 아님 (KST ${todayDay}일, 실행일=1일)`,
      processed: 0,
      currentMonth,
    });
  }

  // 활성 PT 사용자 (signed 계약, is_test_account=false)
  const { data: ptUsers } = await serviceClient
    .from('pt_users')
    .select(`id, profile_id, created_at, share_percentage, billing_excluded_until, contracts!inner(status)`)
    .eq('contracts.status', 'signed')
    .eq('is_test_account', false);

  if (!ptUsers || ptUsers.length === 0) {
    return NextResponse.json({ success: true, message: '대상 PT 유저 없음', processed: 0, targetMonth });
  }

  // 오늘 날짜(KST)
  const kst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  const todayDateStr = kst.toISOString().slice(0, 10);

  let created = 0;
  let skippedExisting = 0;
  let skippedNoRevenue = 0;
  let skippedExcluded = 0;
  let skippedGrace = 0;
  let errored = 0;

  for (const ptUser of ptUsers) {
    // 결제 제외 기간이면 보고서 자동 생성 skip — 결제 안 일어나니 보고서도 만들 필요 없음
    const excludedUntil = (ptUser as { billing_excluded_until?: string | null }).billing_excluded_until;
    if (excludedUntil && todayDateStr <= excludedUntil) {
      skippedExcluded++;
      continue;
    }

    // 등록월 유예 — 첫 대상월(등록 다음 달) 이전이면 정산 대상 아님.
    //   리포트 자동생성 + "직접 보고 필요" 알림 모두 skip. (가입월을 청구하던 버그 차단)
    const createdAt = (ptUser as { created_at?: string }).created_at;
    if (createdAt && !isEligibleForMonth(createdAt, targetMonth)) {
      skippedGrace++;
      continue;
    }

    try {
      // 직전 달 보고서 이미 있으면 skip
      const { data: existing } = await serviceClient
        .from('monthly_reports')
        .select('id')
        .eq('pt_user_id', ptUser.id)
        .eq('year_month', targetMonth)
        .maybeSingle();
      if (existing) {
        skippedExisting++;
        continue;
      }

      // 쿠팡 API 자동 sync 데이터 조회
      // settlement(정산) + orders(주문) 둘 다 가져와 더 큰 값을 매출로 사용.
      // 신규 셀러는 정산 지연으로 total_sales=0인데 orders는 매출 있는 케이스가 많다.
      const { data: snapshot } = await serviceClient
        .from('api_revenue_snapshots')
        .select('total_sales, total_commission, total_shipping, total_returns, total_settlement, total_sales_orders')
        .eq('pt_user_id', ptUser.id)
        .eq('year_month', targetMonth)
        .maybeSingle();

      // 방법1: 청구 매출 = 쿠팡 "정산기준(net, 반품·취소 반영)" 만 사용.
      //   주문기준(total_sales_orders, 반품 차감 전 총액)은 청구에 쓰지 않는다 (과다청구 차단).
      //   대상월이 전전월이라 정산은 이미 확정 상태.
      const settlementNet = snapshot ? Number(snapshot.total_sales) || 0 : 0;

      if (!snapshot || settlementNet <= 0) {
        skippedNoRevenue++;
        // 쿠팡 API 로 그 달을 동기화했는데 매출 0 → 청구할 것도, 할 일도 없다. 알림 안 보냄.
        if (snapshot) continue;
        // 스냅샷 자체가 없음(API 미연동 등) — 사용자 직접 보고 안내 알림
        await createNotification(serviceClient, {
          userId: ptUser.profile_id,
          type: 'fee_payment',
          title: `${targetMonth} 매출 데이터 없음 — 직접 보고 필요`,
          message: `${targetMonth} 쿠팡 API 매출 데이터가 비어있어 자동 보고서를 생성하지 못했습니다. /my/report 에서 직접 보고해주세요.`,
          link: '/my/report',
        });
        continue;
      }

      // 비용 계산 — 기본 rate (사용자가 후속 수정 가능)
      // 매출 = 정산 확정 net (반품 이미 반영). 주문기준 미사용.
      const revenue = settlementNet;
      const costs = buildCostBreakdown(revenue, 0); // 광고비는 사용자가 추가 입력
      const netProfit = calculateNetProfit(revenue, costs);
      // PT생별 지정 수수료율 사용(미지정 시 30%). auto-billing 이 이 리포트를 그대로 청구하므로 핵심.
      const sharePct = (ptUser as { share_percentage?: number | null }).share_percentage ?? 30;
      const depositAmount = calculateDeposit(revenue, costs, sharePct);
      // 한시 수수료 할인(매출월 지정) — 공급가액만 할인, VAT 는 할인 후 금액 기준.
      //   calculated_deposit/admin_deposit_amount 는 할인 전 금액 유지(할인액 추적용).
      const { vat: vatCalc } = calculatePromoVat(depositAmount, targetMonth);
      // 청구액 0원(수수료율 0% 또는 순이익≤0)이면 청구 사이클에 넣지 않는다.
      //   awaiting_payment 로 두면 auto-billing 은 0원이라 skip 하지만, fee-payment-check 가
      //   마감일 초과 시 overdue→suspended(프로그램 접근 락)로 올려버려 "0원인데 락" 버그가 됨.
      //   → 즉시 'paid'(청구 불필요)로 종결.
      const nothingToBill = vatCalc.totalWithVat <= 0;
      const nowIso = new Date().toISOString();

      // monthly_reports row 자동 생성 — 즉시 청구 가능 상태로
      const { error: insertErr } = await serviceClient
        .from('monthly_reports')
        .insert({
          pt_user_id: ptUser.id,
          year_month: targetMonth,
          reported_revenue: revenue,
          calculated_deposit: depositAmount,
          // 핵심: 자동 생성 + 즉시 reviewed 처리 (PT생 확정 단계 제거)
          payment_status: 'reviewed',
          admin_deposit_amount: depositAmount,
          reviewed_at: new Date().toISOString(),
          cost_product: costs.cost_product,
          cost_commission: costs.cost_commission,
          cost_advertising: costs.cost_advertising,
          cost_returns: costs.cost_returns,
          cost_shipping: costs.cost_shipping,
          cost_tax: costs.cost_tax,
          api_verified: true,
          api_settlement_data: snapshot,
          supply_amount: vatCalc.supplyAmount,
          vat_amount: vatCalc.vatAmount,
          total_with_vat: vatCalc.totalWithVat,
          input_source: 'api_auto',
          // 핵심: 즉시 청구 대상으로 — PT생이 광고비 수정하면 그 값으로 재계산되지만
          // 미수정 시 광고비 0 가정으로 자동결제 진행 (확정 대기로 영원히 막히는 버그 차단)
          fee_payment_status: nothingToBill ? 'paid' : 'awaiting_payment',
          fee_payment_deadline: nothingToBill ? null : feePaymentDeadlineISO(billingAnchorMonth),
          fee_paid_at: nothingToBill ? nowIso : null,
          fee_surcharge_amount: 0,
          fee_interest_amount: 0,
        });

      if (insertErr) {
        // (pt_user_id, year_month) UNIQUE 위반은 race로 가능 — skip 처리
        if (/duplicate key|unique/i.test(insertErr.message)) {
          skippedExisting++;
        } else {
          errored++;
          console.error(`[monthly-report-auto-create] ${ptUser.id} insert 실패:`, insertErr.message);
        }
        continue;
      }

      created++;

      // PT생에게 "광고비 입력 기회" 알림 — 3일 청구 전까지 입력하면 수수료 줄어듦
      await createNotification(serviceClient, {
        userId: ptUser.profile_id,
        type: 'fee_payment',
        title: `${targetMonth} 매출 보고서 자동 생성 완료 — 매월 3일 자동결제`,
        message: `${targetMonth} 매출(${revenue.toLocaleString()}원) 기반 수수료가 매월 3일에 자동 결제됩니다. 광고비를 직접 입력하시면 수수료가 줄어드니, 청구일 전까지 /my/report 에서 광고비를 입력해주세요. (미입력 시 광고비 0 가정으로 자동 청구)`,
        link: '/my/report',
      });
    } catch (err) {
      errored++;
      console.error(`[monthly-report-auto-create] ${ptUser.id} 처리 중 예외:`, err);
      void logSystemError({ source: 'cron/monthly-report-auto-create', error: err }).catch(() => {});
    }
  }

  return NextResponse.json({
    success: true,
    targetMonth,
    totalUsers: ptUsers.length,
    created,
    skippedExisting,
    skippedNoRevenue,
    skippedExcluded,
    skippedGrace,
    errored,
  });
}
