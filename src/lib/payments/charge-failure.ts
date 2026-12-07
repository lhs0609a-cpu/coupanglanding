/**
 * 카드 청구 실패 후처리 — 단일 출처.
 *
 * auto-billing(cron) 과 execute-billing-now/charge-now(관리자 즉시청구) 가 공유한다.
 *
 * ⚠ 왜 공용으로 뺐나 (2026-11-04):
 *   원래 이 처리는 auto-billing 안에만 인라인으로 있었다. 관리자 즉시청구 경로에는
 *   통째로 빠져 있어서, 그 경로로 결제가 거절되면
 *     1) PT생에게 알림이 **안 가고**
 *     2) payment_overdue_since 가 **안 찍혀** payment-lock-update 가 락 레벨을 올리지 못하고
 *     3) 락 레벨이 0 이라 DashboardLayout 의 경고 모달도 **영영 안 뜬다**
 *   즉 거절당한 셀러가 자기가 미납인 줄 모르는 채 방치됐다. 실측(2026-11-04): 거절 5건 중
 *   4명이 아무 알림도 못 받았고, 그중 한 명은 직전에 받은 "결제 완료" 알림만 보고 있었다.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { isRetryable, failureLabel, isBillingKeyInvalid } from './failure-codes';
import { createNotification } from '@/lib/utils/notifications';

export interface ChargeFailureContext {
  ptUserId: string;
  profileId: string;
  /** 결제에 쓴 카드 — 빌링키 무효 시 비활성화 대상 */
  cardId: string;
  yearMonth: string;
  /** KST 기준 오늘 (yyyy-MM-dd) — 연체 시작일로 기록 */
  todayDateStr: string;
  /** 문구 분기용. 'auto' 는 자동 재시도를 약속할 수 있고 'admin' 은 아니다. */
  source: 'auto' | 'admin';
}

/**
 * 연체 마킹 — 이미 찍혀 있으면 덮어쓰지 않는다(연체 시작일이 뒤로 밀리면 락 단계가 리셋된다).
 * @returns 이번 호출로 새로 마킹됐으면 true
 */
export async function markOverdue(
  supabase: SupabaseClient,
  ptUserId: string,
  todayDateStr: string,
): Promise<boolean> {
  const { data } = await supabase
    .from('pt_users')
    .update({ payment_overdue_since: todayDateStr })
    .eq('id', ptUserId)
    .is('payment_overdue_since', null)
    .select('id');
  return !!data && data.length > 0;
}

/**
 * 결제 거절 후처리 — 연체 마킹 + 카드 비활성화(빌링키 무효 시) + 사용자 알림.
 * 트랜잭션 행 갱신은 호출부가 한다(실패 메시지 문구가 경로마다 다르므로).
 */
export async function handleChargeFailure(
  supabase: SupabaseClient,
  ctx: ChargeFailureContext,
  code: string,
  rawMessage?: string | null,
): Promise<{ markedOverdue: boolean; retryScheduled: boolean }> {
  const reason = failureLabel(code, rawMessage);
  const retryable = isRetryable(code);
  const auto = ctx.source === 'auto';

  // 재시도 가능하든 아니든 연체는 마킹한다 — 이게 있어야 락 단계가 올라가고 경고 모달이 뜬다.
  const markedOverdue = await markOverdue(supabase, ctx.ptUserId, ctx.todayDateStr);

  if (retryable) {
    // 자동 재시도 큐에 올라간다(payment-retry cron 이 next_retry_at 보고 집어간다).
    await supabase
      .from('pt_users')
      .update({ payment_retry_in_progress: true })
      .eq('id', ctx.ptUserId);

    await createNotification(supabase, {
      userId: ctx.profileId,
      type: 'fee_payment',
      title: '수수료 결제 일시 실패 — 자동 재시도 예정',
      message: `${ctx.yearMonth} 수수료 결제가 일시적 사유(${reason})로 실패했습니다.`
        + ` 24시간 후 자동으로 재시도됩니다. (최대 3회)`,
      link: '/my/report',
    });
    return { markedOverdue, retryScheduled: true };
  }

  // 빌링키 자체가 무효/만료 → 같은 카드로 반복 시도되지 않게 즉시 비활성화.
  if (isBillingKeyInvalid(code)) {
    await supabase
      .from('billing_cards')
      .update({ is_active: false, is_primary: false })
      .eq('id', ctx.cardId);

    await createNotification(supabase, {
      userId: ctx.profileId,
      type: 'fee_payment',
      title: '등록된 카드를 사용할 수 없습니다 — 카드 재등록 필요',
      message: `${ctx.yearMonth} 수수료 결제가 실패했습니다. 사유: ${reason}.`
        + ` 등록된 카드를 더 이상 사용할 수 없어 자동으로 비활성화했습니다.`
        + ` 결제 설정에서 다른 카드를 등록해주세요.`,
      link: '/my/settings',
    });
    return { markedOverdue, retryScheduled: false };
  }

  await createNotification(supabase, {
    userId: ctx.profileId,
    type: 'fee_payment',
    title: '수수료 결제 실패 — 결제 수단 변경 필요',
    message: `${ctx.yearMonth} 수수료 결제가 실패했습니다. 사유: ${reason}.`
      + ` 카드 자체 문제로 ${auto ? '자동 재시도 대상이 아닙니다' : '재시도해도 같은 결과가 납니다'}.`
      + ` 카드사에 한도·정지 여부를 확인한 뒤 결제 설정에서 등록된 카드로 다시 결제하시거나, 다른 카드로 결제해주세요.`
      + ` 미납이 계속되면 서비스 이용이 단계적으로 제한됩니다.`,
    link: '/my/settings',
  });
  return { markedOverdue, retryScheduled: false };
}
