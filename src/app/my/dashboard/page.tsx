'use client';

import { useState, useEffect, useMemo } from 'react';
import { createClient } from '@/lib/supabase/client';
import type { PtUser, MonthlyReport } from '@/lib/supabase/types';
import { getReportTargetMonth, getSettlementDDay, getSettlementStatus, isEligibleForMonth } from '@/lib/utils/settlement';
import EducationProgressWidget from '@/components/education/EducationProgressWidget';
import TrendingKeywordsWidget from '@/components/my/TrendingKeywordsWidget';
import EmergencyAlertWidget from '@/components/my/EmergencyAlertWidget';
import GrowthRoadmapWidget from '@/components/my/GrowthRoadmapWidget';
import ArenaWidget from '@/components/my/ArenaWidget';
import SettlementDDayBanner from '@/components/settlement/SettlementDDayBanner';
import FeePaymentBanner from '@/components/settlement/FeePaymentBanner';
import type { FeePaymentStatus } from '@/lib/supabase/types';
import ApiConnectionBanner from '@/components/settlement/ApiConnectionBanner';
import CoupangOverviewWidget from '@/components/my/CoupangOverviewWidget';
import Card from '@/components/ui/Card';
import WelcomeTutorial from '@/components/tutorial/WelcomeTutorial';
import FeatureTutorial from '@/components/tutorial/FeatureTutorial';
import TutorialHubWidget from '@/components/tutorial/TutorialHubWidget';
import CardRegistrationPrompt from '@/components/payments/CardRegistrationPrompt';
import { ClipboardList, GraduationCap, ArrowRight, AlertCircle } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';

export default function MyDashboardPage() {
  const [ptUser, setPtUser] = useState<PtUser | null>(null);
  const [isTrainer, setIsTrainer] = useState(false);
  const [loading, setLoading] = useState(true);
  const [currentReport, setCurrentReport] = useState<MonthlyReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  const supabase = useMemo(() => createClient(), []);
  const router = useRouter();

  // ── 가입 직후에는 대시보드가 아니라 아카데미로 보낸다 ──────────────
  //   대시보드는 이미 운영 중인 사람을 위한 화면이다. 아직 아무것도 안 한 사람은
  //   여기서 무엇을 눌러야 할지 모르고 멈춘다. 한 번 안내를 본 뒤로는(intro_seen_at)
  //   다시 낚아채지 않는다.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/academy/intro');
        if (!res.ok || cancelled) return;
        const info = await res.json();
        if (!info.seen && !info.hasProgress) router.replace('/my/academy');
      } catch { /* 안내 실패가 대시보드를 막지는 않는다 */ }
    })();
    return () => { cancelled = true; };
  }, [router]);

  const targetMonth = getReportTargetMonth();
  const dday = getSettlementDDay(targetMonth);
  const eligible = ptUser ? isEligibleForMonth(ptUser.created_at, targetMonth) : false;
  const reportStatus = ptUser
    ? getSettlementStatus(ptUser.created_at, currentReport?.payment_status || null, targetMonth)
    : 'not_eligible';

  useEffect(() => {
    (async () => {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        const user = session?.user ?? null;
        if (!user) {
          setLoading(false);
          return;
        }

        const { data: ptUserData } = await supabase
          .from('pt_users')
          .select('*')
          .eq('profile_id', user.id)
          .maybeSingle();

        if (ptUserData) {
          setPtUser(ptUserData as PtUser);

          // 현재 보고 대상월 리포트 조회
          const { data: reportData } = await supabase
            .from('monthly_reports')
            .select('*')
            .eq('pt_user_id', (ptUserData as PtUser).id)
            .eq('year_month', getReportTargetMonth())
            .maybeSingle();

          if (reportData) {
            setCurrentReport(reportData as MonthlyReport);
          }

          // 트레이너 여부 확인
          const { data: trainer } = await supabase
            .from('trainers')
            .select('id')
            .eq('pt_user_id', (ptUserData as PtUser).id)
            .eq('status', 'approved')
            .maybeSingle();

          setIsTrainer(!!trainer);
        }
      } catch (err) {
        console.error('Dashboard data fetch error:', err);
        setError('데이터를 불러오지 못했습니다.');
      } finally {
        setLoading(false);
      }
    })();
  }, [supabase]);

  if (loading) {
    return (
      <div className="max-w-4xl mx-auto">
        <Card>
          <div className="py-8 text-center text-gray-400">불러오는 중...</div>
        </Card>
      </div>
    );
  }

  return (
    <div className="max-w-4xl mx-auto space-y-6">
      {/* 웰컴 튜토리얼 (첫 방문 시) */}
      <WelcomeTutorial />

      {/* 대시보드 기능 튜토리얼 */}
      <FeatureTutorial featureKey="dashboard" />

      {/* 에러 배너 */}
      {error && (
        <div className="flex items-center gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-red-700">
          <AlertCircle className="w-5 h-5 shrink-0" />
          <p className="text-sm font-medium">{error}</p>
        </div>
      )}

      {/* API 미연동 경고 배너 (dismiss 불가, 항상 표시)
          - 테스트 계정: 모든 결제 관련 알림 면제
          - coupang_vendor_id 가 세팅돼 있으면 이미 연동 완료로 간주
            (플래그 갱신 지연/row 미스매치 방어) */}
      {ptUser && !ptUser.coupang_api_connected && !ptUser.is_test_account && !ptUser.coupang_vendor_id && (
        <ApiConnectionBanner
          variant="nudge"
          daysSinceJoin={Math.floor((Date.now() - new Date(ptUser.created_at).getTime()) / (1000 * 60 * 60 * 24))}
        />
      )}

      {/* 쿠팡 연동 현황 위젯 (API 연동 완료 시 — vendor_id 기반 판정) */}
      {ptUser && (ptUser.coupang_api_connected || !!ptUser.coupang_vendor_id) && <CoupangOverviewWidget />}

      {/* 정산 D-Day 배너 — 매출 정산 자동화로 비표시 (2026-12-07) */}
      {false && ptUser && (
        <SettlementDDayBanner
          variant="compact"
          yearMonth={targetMonth}
          dday={dday}
          reportStatus={reportStatus}
          eligible={eligible}
        />
      )}

      {/* 수수료 납부 D-Day 배너 */}
      {currentReport && currentReport.fee_payment_status !== 'not_applicable' && currentReport.fee_payment_status !== 'paid' && (
        <FeePaymentBanner
          variant="compact"
          feePaymentStatus={currentReport.fee_payment_status as FeePaymentStatus}
          feePaymentDeadline={currentReport.fee_payment_deadline}
          unpaidAmount={currentReport.total_with_vat}
          yearMonth={targetMonth}
          feeSurchargeAmount={currentReport.fee_surcharge_amount}
          feeInterestAmount={currentReport.fee_interest_amount}
        />
      )}

      {/* 카드 등록 유도 — 미납 시 강한 compact, 정산대상이면 compact, 아직 대상 아니면 full 안내 */}
      {ptUser && (() => {
        const hasUnpaid = !!currentReport && ['awaiting_payment', 'overdue'].includes(currentReport.fee_payment_status);
        const showVariant = hasUnpaid ? 'compact' : (eligible ? 'compact' : 'full');
        return (
          <CardRegistrationPrompt
            variant={showVariant}
            eligible={eligible}
            hasUnpaidFee={hasUnpaid}
          />
        );
      })()}

      <div className="flex items-center gap-3">
        <ClipboardList className="w-6 h-6 text-[#E31837]" />
        <h1 className="text-2xl font-bold text-gray-900">대시보드</h1>
      </div>

      {/* 트레이너 바로가기 */}
      {isTrainer && (
        <Link href="/my/trainer">
          <Card className="hover:border-[#E31837] hover:shadow-md transition cursor-pointer">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 bg-purple-100 rounded-lg flex items-center justify-center">
                  <GraduationCap className="w-5 h-5 text-purple-600" />
                </div>
                <div>
                  <p className="font-bold text-gray-900">트레이너 대시보드</p>
                  <p className="text-sm text-gray-500">교육생 관리 및 보너스 확인</p>
                </div>
              </div>
              <ArrowRight className="w-5 h-5 text-gray-400" />
            </div>
          </Card>
        </Link>
      )}

      {/* 긴급 대응 위젯 */}
      <EmergencyAlertWidget />

      {/* 셀러 아레나 위젯 */}
      <ArenaWidget />

      {/* 성장 로드맵 위젯 */}
      <GrowthRoadmapWidget />

      {/* 트렌드 키워드 위젯 */}
      <TrendingKeywordsWidget />

      {ptUser ? (
        <EducationProgressWidget ptUserId={ptUser.id} />
      ) : (
        <Card>
          <div className="py-8 text-center text-gray-500">
            PT 사용자 정보를 찾을 수 없습니다.
          </div>
        </Card>
      )}

      {/* 튜토리얼 허브 위젯 */}
      <TutorialHubWidget />
    </div>
  );
}
