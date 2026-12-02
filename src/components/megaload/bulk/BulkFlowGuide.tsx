'use client';

import { CheckCircle2, Loader2, Lock, ArrowRight, Clock } from 'lucide-react';

/**
 * 대량 등록 진행 안내 — "지금 할 일 / 기다리는 것 / 그다음 단계"를 한눈에 보여준다.
 * 상태는 전부 부모(BulkRegisterPanel)가 넘기는 실측 값에서 파생한다. 여기서 작업을 실행하지 않는다.
 */
export interface BulkFlowGuideProps {
  step: 1 | 2 | 3;
  productCount: number;
  selectedCount: number;
  autoMatchingProgress: { done: number; total: number } | null;
  imageFilterProgress: { done: number; total: number; phase: 'idle' | 'running' | 'complete' };
  titleGenProgress: { done: number; total: number } | null;
  contentGenProgress: { done: number; total: number } | null;
  prepareAllPhase: 'idle' | 'waiting_auto' | 'validating' | 'uploading' | 'complete' | 'error';
  validationPhase: 'idle' | 'local' | 'deep' | 'dryrun' | 'preupload' | 'complete';
  imagePreuploadProgress: { total: number; done: number; phase: 'idle' | 'uploading' | 'complete' | 'error' };
  registerableCount: number;
  validationWarningCount: number;
  validationErrorCount: number;
  preflightPhase: 'idle' | 'running' | 'complete' | 'error';
  canRegister: boolean;
  registering: boolean;
}

type Status = 'done' | 'current' | 'waiting' | 'locked' | 'error';

interface Stage {
  key: string;
  title: string;
  status: Status;
  /** 현재 상태 한 줄: 할 일(current) / 기다리는 이유+진행률(waiting) / 막힌 이유(locked) */
  line: string;
}

const isRunning = (p: { done: number; total: number } | null | undefined) =>
  !!p && p.total > 0 && p.done < p.total;

export default function BulkFlowGuide(p: BulkFlowGuideProps) {
  // 1단계 안에서 자동으로 도는 것들 (사람이 할 일 없음)
  const autoRunning =
    isRunning(p.autoMatchingProgress) ||
    p.imageFilterProgress.phase === 'running' ||
    isRunning(p.titleGenProgress) ||
    isRunning(p.contentGenProgress);

  const autoRunningLine = (() => {
    const parts: string[] = [];
    if (isRunning(p.autoMatchingProgress)) parts.push(`카테고리 ${p.autoMatchingProgress!.done}/${p.autoMatchingProgress!.total}`);
    if (p.imageFilterProgress.phase === 'running') parts.push(`이미지 분석 ${p.imageFilterProgress.done}/${p.imageFilterProgress.total}`);
    if (isRunning(p.titleGenProgress)) parts.push(`노출상품명 ${p.titleGenProgress!.done}/${p.titleGenProgress!.total}`);
    if (isRunning(p.contentGenProgress)) parts.push(`상세페이지 ${p.contentGenProgress!.done}/${p.contentGenProgress!.total}`);
    return parts.join(' · ');
  })();

  const prepRunning = p.prepareAllPhase === 'waiting_auto' || p.prepareAllPhase === 'validating' || p.prepareAllPhase === 'uploading';
  const prepDone = p.prepareAllPhase === 'complete' ||
    (p.validationPhase === 'complete' && p.imagePreuploadProgress.phase === 'complete');
  const prepError = p.prepareAllPhase === 'error' || p.imagePreuploadProgress.phase === 'error';
  const prepStarted = p.prepareAllPhase !== 'idle' || p.validationPhase !== 'idle';

  const prepWaitLine = (() => {
    if (p.prepareAllPhase === 'waiting_auto' || autoRunning) return `자동 준비 중 — ${autoRunningLine || '마무리 중'}`;
    if (p.prepareAllPhase === 'validating' || p.validationPhase !== 'complete') return '전체 검증 중 (쿠팡 규격 확인)';
    if (p.prepareAllPhase === 'uploading' || p.imagePreuploadProgress.phase === 'uploading') {
      return `이미지 업로드 중 ${p.imagePreuploadProgress.done}/${p.imagePreuploadProgress.total}`;
    }
    return '처리 중';
  })();

  const problems = p.validationWarningCount + p.validationErrorCount;

  // 1 설정 · 스캔
  const s1Status: Status = p.step === 1 ? 'current' : 'done';
  // 2 한번에 준비 (자동 파이프라인 → 전체 검증 → 이미지 업로드)
  const s2Status: Status = prepDone ? 'done'
    : prepError ? 'error'
    : prepRunning ? 'waiting'
    : p.step >= 2 && p.productCount > 0 ? 'current'
    : 'locked';
  // 3 상품 확인 · 사전 점검
  const s3Status: Status = p.preflightPhase === 'complete' && p.canRegister ? 'done'
    : p.preflightPhase === 'running' ? 'waiting'
    : p.preflightPhase === 'error' ? 'error'
    : prepDone && p.registerableCount > 0 ? 'current'
    : prepDone ? 'current'
    : 'locked';
  // 4 등록
  const s4Status: Status = p.step === 3 ? 'done'
    : p.registering ? 'waiting'
    : p.canRegister ? 'current'
    : 'locked';

  const stages: Stage[] = [
    {
      key: 's1', title: '설정 · 폴더 스캔', status: s1Status,
      line: s1Status === 'current'
        ? (p.productCount === 0 ? '발송지·반품지를 고르고 상품 폴더를 스캔하세요.' : '설정을 확인한 뒤 아래 [한번에 준비] 를 누르세요.')
        : `${p.productCount}개 스캔 완료`,
    },
    {
      key: 's2', title: '한번에 준비', status: s2Status,
      line: s2Status === 'waiting' ? `⏳ ${prepWaitLine} — 끝날 때까지 기다리세요.`
        : s2Status === 'error' ? '이미지 업로드에 실패한 건이 있어요. 검증 대시보드의 실패 내용을 확인하고 [한번에 준비] 를 다시 누르세요.'
        : s2Status === 'done' ? '자동 준비 · 검증 · 이미지 업로드 완료.'
        : s2Status === 'current'
          ? (prepStarted ? '[한번에 준비] 를 다시 누르면 전부 새로 진행합니다.'
            : '[한번에 준비] 버튼 한 번으로 ① 자동 준비 → ② 전체 검증 → ③ 이미지 업로드가 순서대로 진행됩니다.')
          : '스캔이 끝나면 열립니다.',
    },
    {
      key: 's3', title: '상품 확인 · 사전 점검', status: s3Status,
      line: s3Status === 'waiting' ? '⏳ 사전 점검 중 — 기다리세요.'
        : s3Status === 'error' ? '사전 점검이 실패했어요. [사전 점검] 을 다시 누르세요.'
        : s3Status === 'done' ? '점검 통과. 등록할 준비가 됐어요.'
        : s3Status === 'current' && p.registerableCount === 0
          ? `등록 가능 0개 — 경고 ${p.validationWarningCount}·오류 ${p.validationErrorCount}개 상품을 고치거나 제외하세요. (검증 대시보드에서 확인)`
          : s3Status === 'current' ? `[사전 점검] 을 눌러 쿠팡 규격 통과를 확인하세요. 등록 가능 ${p.registerableCount}개.`
          : '2단계가 끝나면 열립니다.',
    },
    {
      key: 's4', title: '등록', status: s4Status,
      line: s4Status === 'waiting' ? '⏳ 쿠팡에 등록 중 — 끝날 때까지 페이지를 떠나지 마세요.'
        : s4Status === 'current' ? `책임 확인 후 [쿠팡에 등록] — ${p.registerableCount || p.selectedCount}개 대상.`
        : s4Status === 'done' ? '등록 단계 완료. 결과를 확인하세요.'
        : '사전 점검이 통과하면 열립니다.',
    },
  ];

  const currentIdx = stages.findIndex((s) => s.status === 'current' || s.status === 'waiting' || s.status === 'error');
  const active = currentIdx >= 0 ? stages[currentIdx] : null;
  const next = currentIdx >= 0 ? stages[currentIdx + 1] : undefined;

  const banner = (() => {
    if (!active) return { tone: 'green' as const, head: '🎉 모든 단계가 끝났어요', sub: '' };
    if (active.status === 'waiting') return { tone: 'amber' as const, head: `지금은 기다리는 중 — ${active.title}`, sub: active.line.replace('⏳ ', '') };
    if (active.status === 'error') return { tone: 'red' as const, head: `확인 필요 — ${active.title}`, sub: active.line };
    return { tone: 'red' as const, head: `지금 할 일 — ${active.title}`, sub: active.line };
  })();

  const toneCls = {
    green: 'bg-green-50 border-green-300 text-green-900',
    amber: 'bg-amber-50 border-amber-300 text-amber-900',
    red: 'bg-red-50 border-red-300 text-red-900',
  }[banner.tone];

  return (
    <div className="space-y-3">
      <div className={`rounded-xl border-2 px-4 py-3 ${toneCls}`}>
        <p className="text-base font-bold">{banner.head}</p>
        {banner.sub && <p className="mt-0.5 text-sm">{banner.sub}</p>}
        {next && (
          <p className="mt-2 flex items-center gap-1 text-xs font-medium opacity-80">
            <ArrowRight className="h-3.5 w-3.5" /> 그다음: {next.title}
          </p>
        )}
        {problems > 0 && p.step === 2 && (
          <p className="mt-1 text-xs opacity-70">경고·오류 합계 {problems}개 — 상품 목록의 빨간·노란 칸을 확인하세요.</p>
        )}
      </div>

      <ol className="grid grid-cols-1 gap-2 md:grid-cols-4">
        {stages.map((s, i) => {
          const cls = {
            done: 'border-green-300 bg-green-50 text-green-800',
            current: 'border-[#E31837] bg-white text-gray-900 shadow-md ring-2 ring-[#E31837]/30',
            waiting: 'border-amber-300 bg-amber-50 text-amber-900',
            locked: 'border-gray-200 bg-gray-50 text-gray-400',
            error: 'border-red-400 bg-red-50 text-red-800',
          }[s.status];
          return (
            <li key={s.key} className={`rounded-lg border px-3 py-2.5 ${cls}`}>
              <div className="flex items-center gap-2">
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-white text-xs font-bold ring-1 ring-current/20">
                  {s.status === 'done' ? <CheckCircle2 className="h-4 w-4 text-green-600" />
                    : s.status === 'waiting' ? <Loader2 className="h-4 w-4 animate-spin text-amber-600" />
                    : s.status === 'locked' ? <Lock className="h-3.5 w-3.5" />
                    : s.status === 'error' ? <Clock className="h-3.5 w-3.5" />
                    : <span>{i + 1}</span>}
                </span>
                <span className="text-sm font-semibold">{i + 1}단계 · {s.title}</span>
              </div>
              <p className="mt-1 text-xs leading-snug opacity-90">
                {s.status === 'done' ? '완료' : s.status === 'waiting' ? '기다리는 중' : s.status === 'current' ? '지금 할 일' : s.status === 'error' ? '확인 필요' : '잠금 — 앞 단계 후'}
              </p>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
