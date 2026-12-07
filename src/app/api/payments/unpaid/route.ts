import { NextResponse } from 'next/server';
import { createClient, createServiceClient } from '@/lib/supabase/server';
import { calculateFeePenalty, getFeePaymentDDay } from '@/lib/utils/fee-penalty';
import { logSystemError } from '@/lib/utils/system-log';

/**
 * GET /api/payments/unpaid
 * 로그인한 PT생 본인의 미납 수수료 목록 — 결제 설정 화면에서 "등록된 카드로 바로 결제" 에 쓴다.
 *
 * 왜 필요한가 (2026-12-07): 자동결제가 거절되면 경고창의 "지금 결제하기" 가 /my/settings 로
 * 보내는데, 거기엔 카드 등록·변경만 있고 결제 버튼이 없었다. 그래서 잔액만 채우면 되는
 * 셀러도 카드를 바꾸는 것 말고는 할 수 있는 게 없었다.
 *
 * 금액(연체금 포함)은 /api/payments/execute 와 같은 식으로 계산한다 — 실제 청구는 execute 가
 * 서버에서 다시 계산하므로 여기 값은 표시용이다.
 */
export async function GET() {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: '인증 필요' }, { status: 401 });

    const { data: ptUser } = await supabase
      .from('pt_users')
      .select('id')
      .eq('profile_id', user.id)
      .maybeSingle();
    if (!ptUser) return NextResponse.json({ reports: [] });

    const serviceClient = await createServiceClient();
    const { data: rows, error } = await serviceClient
      .from('monthly_reports')
      .select('id, year_month, total_with_vat, fee_payment_status, fee_payment_deadline')
      .eq('pt_user_id', ptUser.id)
      .in('fee_payment_status', ['awaiting_payment', 'overdue', 'suspended'])
      .order('year_month', { ascending: true });
    if (error) throw error;

    const reports = (rows || [])
      .filter((r) => (r.total_with_vat || 0) > 0)
      .map((r) => {
        const amount = r.total_with_vat || 0;
        let penaltyAmount = 0;
        if (r.fee_payment_deadline) {
          const dday = getFeePaymentDDay(r.fee_payment_deadline);
          if (dday < 0) penaltyAmount = calculateFeePenalty(amount, Math.abs(dday)).totalPenalty;
        }
        return {
          id: r.id as string,
          yearMonth: r.year_month as string,
          amount,
          penaltyAmount,
          status: r.fee_payment_status as string,
          deadline: (r.fee_payment_deadline as string | null) ?? null,
        };
      });

    return NextResponse.json({ reports });
  } catch (err) {
    console.error('GET /api/payments/unpaid error:', err);
    void logSystemError({ source: 'payments/unpaid', error: err }).catch(() => {});
    return NextResponse.json({ error: '미납 내역을 불러오지 못했습니다.' }, { status: 500 });
  }
}
