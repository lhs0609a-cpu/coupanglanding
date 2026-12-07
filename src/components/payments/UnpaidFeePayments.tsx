'use client';

import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Loader2, RefreshCw } from 'lucide-react';
import PaymentButton from '@/components/payments/PaymentButton';
import { formatKRW } from '@/lib/utils/format';

interface UnpaidReport {
  id: string;
  yearMonth: string;
  amount: number;
  penaltyAmount: number;
  status: string;
  deadline: string | null;
}

/**
 * 미납 수수료 — 등록된 카드로 바로 결제.
 * 결제 실패 경고창의 "지금 결제하기" 가 이 화면(/my/settings#pay-now)으로 온다.
 * 미납이 없으면 아무것도 그리지 않는다.
 */
export default function UnpaidFeePayments() {
  const [reports, setReports] = useState<UnpaidReport[] | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await fetch('/api/payments/unpaid', { cache: 'no-store' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '미납 내역을 불러오지 못했습니다.');
      setReports(data.reports || []);
    } catch (e) {
      setError(e instanceof Error ? e.message : '미납 내역을 불러오지 못했습니다.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  if (loading && !reports) {
    return (
      <div id="pay-now" className="flex items-center gap-2 text-sm text-gray-400">
        <Loader2 className="w-4 h-4 animate-spin" /> 미납 수수료 확인 중...
      </div>
    );
  }

  if (error) {
    return (
      <div id="pay-now" className="flex items-center justify-between gap-3 p-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-700">
        <span>{error}</span>
        <button type="button" onClick={() => void load()} className="inline-flex items-center gap-1 text-red-700 hover:underline">
          <RefreshCw className="w-3.5 h-3.5" /> 다시 시도
        </button>
      </div>
    );
  }

  if (!reports || reports.length === 0) return null;

  return (
    <div id="pay-now" className="p-5 bg-amber-50 border-2 border-amber-300 rounded-xl space-y-4">
      <div className="flex items-start gap-2">
        <AlertTriangle className="w-5 h-5 text-amber-600 mt-0.5 shrink-0" />
        <div>
          <p className="font-bold text-amber-900">미납 수수료가 있습니다</p>
          <p className="text-sm text-amber-800 mt-0.5">
            카드를 바꾸지 않아도 됩니다. 잔액·한도를 확인하신 뒤 아래 버튼으로 등록된 카드로 바로 결제하세요.
            다른 카드로 내고 싶으면 결제 창에서 카드를 고르거나 아래에서 새 카드를 등록하면 됩니다.
          </p>
        </div>
      </div>
      {reports.map((r) => (
        <div key={r.id} className="p-4 bg-white border border-amber-200 rounded-lg space-y-3">
          <div className="flex justify-between text-sm">
            <span className="text-gray-700 font-medium">{r.yearMonth} 수수료</span>
            <span className="font-bold text-gray-900">{formatKRW(r.amount + r.penaltyAmount)}</span>
          </div>
          <PaymentButton
            reportId={r.id}
            amount={r.amount}
            penaltyAmount={r.penaltyAmount}
            yearMonth={r.yearMonth}
            onSuccess={() => void load()}
          />
        </div>
      ))}
    </div>
  );
}
