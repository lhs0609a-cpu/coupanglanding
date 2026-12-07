import { createClient, createServiceClient } from '@/lib/supabase/server';
import { redirect } from 'next/navigation';
import MyLayoutClient from './layout-client';
import { getReportTargetMonth, getSettlementDDay, getSettlementStatus, isEligibleForMonth } from '@/lib/utils/settlement';
import type { PtUser, MonthlyReport } from '@/lib/supabase/types';

export const dynamic = 'force-dynamic';

export const metadata = {
  title: '내 PT | 쿠팡 메가로드',
};

export default async function MyLayout({ children }: { children: React.ReactNode }) {
  const supabase = await createClient();
  // getSession()은 JWT 로컬 디코딩 (네트워크 요청 없음, getUser() 대비 수백ms 절약)
  const { data: { session } } = await supabase.auth.getSession();

  if (!session?.user) {
    redirect('/auth/login?redirect=/my/dashboard');
  }

  const user = session.user;

  // 1단계: profile + ptUser 병렬 조회
  const [{ data: profile }, { data: ptUser }] = await Promise.all([
    supabase.from('profiles').select('full_name, role').eq('id', user.id).single(),
    supabase.from('pt_users').select('id, created_at, coupang_api_connected, coupang_vendor_id, payment_lock_level, payment_overdue_since, admin_override_level, payment_lock_exempt_until, billing_excluded_until, is_test_account').eq('profile_id', user.id).maybeSingle(),
  ]);

  // 트레이너 여부 확인 + 정산 D-Day 뱃지 데이터
  let isTrainer = false;
  let settlementBadge: { dday: number; reportStatus: 'not_eligible' | 'pending' | 'submitted' | 'completed' | 'overdue'; eligible: boolean } | undefined;
  let feePaymentBadge: { status: string; deadline: string | null; unpaidAmount: number; yearMonth: string } | undefined;

  let hasPaymentCards = false;
  // 밀린 수수료 총액(월 무관) 과 "직전 결제가 거절됨" 여부 — 경고 모달 노출 판정용
  let unpaidTotal = 0;
  let chargeFailed = false;

  if (ptUser) {
    // fire-and-forget: 마지막 활동 시간 업데이트
    supabase.from('pt_users').update({ last_active_at: new Date().toISOString() }).eq('id', (ptUser as { id: string }).id).then();

    // select 가 일부 필드만 가져오므로 PtUser 전체 구조와 불일치 — unknown 경유 cast.
    // 실제 사용 필드(id, created_at) 는 27행 select 에 포함돼 있어 런타임 안전.
    const ptUserData = ptUser as unknown as PtUser;
    const targetMonth = getReportTargetMonth();
    const dday = getSettlementDDay(targetMonth);
    const eligible = isEligibleForMonth(ptUserData.created_at, targetMonth);

    // 2단계: reportData + trainer 병렬 조회
    const [{ data: reportData }, { data: trainer }] = await Promise.all([
      supabase.from('monthly_reports').select('payment_status, fee_payment_status, fee_payment_deadline, total_with_vat').eq('pt_user_id', ptUserData.id).eq('year_month', targetMonth).maybeSingle(),
      supabase.from('trainers').select('id').eq('pt_user_id', ptUserData.id).eq('status', 'approved').maybeSingle(),
    ]);

    // billing_cards는 마이그레이션 미적용 시에도 안전하게 처리
    try {
      const { data: cards } = await supabase.from('billing_cards').select('id').eq('pt_user_id', ptUserData.id).eq('is_active', true).limit(1);
      hasPaymentCards = (cards || []).length > 0;
    } catch {
      hasPaymentCards = false;
    }

    const reportStatus = getSettlementStatus(
      ptUserData.created_at,
      (reportData as MonthlyReport | null)?.payment_status || null,
      targetMonth,
    );

    // 매출 정산 자동화로 "제출 D-day" 배지는 띄우지 않는다 (2026-12-07)
    void reportStatus; void eligible;

    // 수수료 납부 뱃지 데이터
    const reportRow = reportData as Record<string, unknown> | null;
    const feeStatus = (reportRow?.fee_payment_status as string) || 'not_applicable';
    if (feeStatus !== 'not_applicable' && feeStatus !== 'paid') {
      feePaymentBadge = {
        status: feeStatus,
        deadline: (reportRow?.fee_payment_deadline as string) || null,
        unpaidAmount: (reportRow?.total_with_vat as number) || 0,
        yearMonth: targetMonth,
      };
    }

    // 결제 실패 경고 모달용 신호 — 월 단위인 feePaymentBadge 와 달리 "밀린 전부"를 본다.
    //   feePaymentBadge 는 targetMonth(전월) 리포트만 보므로 몇 달 묵은 미납은 못 잡는다.
    //   (실측 2026-11-04: 6월분이 미납인 셀러에게 뱃지도 모달도 안 뜨고 있었다.)
    //   ⚠ 서비스 클라이언트로 읽는다. payment_transactions 는 PT생 세션으로 읽은 전례가 없어
    //     RLS 에 막히면 조용히 빈 결과가 되고, 그러면 chargeFailed 가 false 로 떨어져
    //     "경고가 안 뜨는" 쪽으로 조용히 실패한다. 서버 컴포넌트이고 본인 pt_user_id 로
    //     스코프를 고정하므로 키 노출도 타인 데이터 접근도 없다.
    const svc = await createServiceClient();
    const [{ data: unpaidRows }, { data: lastTx }] = await Promise.all([
      svc.from('monthly_reports').select('total_with_vat')
        .eq('pt_user_id', ptUserData.id)
        .in('fee_payment_status', ['awaiting_payment', 'overdue', 'suspended']),
      svc.from('payment_transactions').select('status')
        .eq('pt_user_id', ptUserData.id)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle(),
    ]);
    unpaidTotal = (unpaidRows || []).reduce((s, r) => s + (Number((r as { total_with_vat?: number }).total_with_vat) || 0), 0);
    // 낼 돈이 있는데 (직전 결제가 거절됐거나 / 카드가 아예 없는) 경우만 경고한다.
    //   아직 아무 시도도 안 한 정상 미납(마감 전)에는 띄우지 않는다 — 뱃지로 충분하다.
    chargeFailed = unpaidTotal > 0
      && ((lastTx as { status?: string } | null)?.status === 'failed' || !hasPaymentCards);

    isTrainer = !!trainer;
  }

  const ptUserRow = ptUser as Record<string, unknown> | null;
  const isTestAccount = !!ptUserRow?.is_test_account;
  // 연동 판정: connected 플래그 우선, 플래그가 false 라도 vendor_id 가 세팅돼
  // 있으면 이미 연동 완료로 간주 (router.refresh 타이밍 이슈로 플래그 갱신이
  // 지연되는 경우 방어). 테스트 계정은 배너 표시 자체를 막기 위해 connected=true.
  const hasVendorId = !!ptUserRow?.coupang_vendor_id;
  const coupangApiConnected =
    isTestAccount || !!ptUserRow?.coupang_api_connected || hasVendorId;

  // Lock 정보 — admin_override_level 우선. 테스트 계정이면 전부 정상(0)으로 리턴
  // 결제 제외(billing_excluded_until) 또는 락 면제(payment_lock_exempt_until) 활성 시 lockLevel=0 강제.
  // middleware/cron/megaload-layout 과 동일하게 >= today (D-Day 포함).
  const todayStr = new Date().toISOString().slice(0, 10);
  const exemptUntil = (ptUserRow?.payment_lock_exempt_until as string | null) ?? null;
  const billingExcludedUntil = (ptUserRow?.billing_excluded_until as string | null) ?? null;
  const exemptActive =
    (!!exemptUntil && exemptUntil >= todayStr) ||
    (!!billingExcludedUntil && billingExcludedUntil >= todayStr);
  const rawLevel = exemptActive
    ? 0
    : ((ptUserRow?.admin_override_level as number | null) ?? (ptUserRow?.payment_lock_level as number | null) ?? 0);
  const paymentLock = ptUserRow && !isTestAccount ? {
    lockLevel: Math.max(0, Math.min(3, rawLevel)) as 0 | 1 | 2 | 3,
    overdueSince: (ptUserRow.payment_overdue_since as string | null) ?? null,
    hasCard: hasPaymentCards,
    exemptUntil,
    // 관리자가 면제·결제제외 처리한 PT생에게 결제 경고를 띄우면 안 된다(뱃지도 같은 이유로 숨긴다).
    chargeFailed: exemptActive ? false : chargeFailed,
    unpaidTotal: exemptActive ? 0 : unpaidTotal,
  } : undefined;

  // 테스트 계정 또는 결제 제외 활성 → 수수료 뱃지도 숨김 (결제 팝업 억제)
  // 결제 제외 PT생은 관리자가 면제 처리한 상태라 미납 알림이 부적절.
  if (isTestAccount || exemptActive) {
    feePaymentBadge = undefined;
  }

  return (
    <MyLayoutClient
      userName={profile?.full_name || user.email || '사용자'}
      userRole={profile?.role || 'pt_user'}
      isTrainer={isTrainer}
      settlementBadge={settlementBadge}
      feePaymentBadge={feePaymentBadge}
      coupangApiConnected={coupangApiConnected}
      hasPaymentCards={hasPaymentCards}
      paymentLock={paymentLock}
    >
      {children}
    </MyLayoutClient>
  );
}
