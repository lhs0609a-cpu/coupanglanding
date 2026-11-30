import { START_SUPPORT } from '@/lib/data/academy/start-support';

const wing = 'https://wing.coupang.com';
const branches = [
  ['품절·고객 취소 요청', 'act3-50-stockout'],
  ['출고·배송 지연', 'act3-60-delay'],
  ['고객 문의·배송완료 후 미수령', 'act4-10-inquiry'],
  ['반품·교환·환불 요청', 'act4-20-return'],
  ['해결되지 않는 분쟁', 'act4-30-difficult'],
  ['브랜드 권리 통지', 'act4-40-brand-notice'],
  ['쿠팡 제재 통지', 'act4-50-coupang-penalty'],
];

export default function JourneyHelp({ stepId, act }: { stepId: string; act: number }) {
  const support = START_SUPPORT[stepId];
  const isMegaload = support?.url.startsWith('/megaload');
  return <>
    {isMegaload && <details className="rounded-xl border border-blue-400/25 p-4 text-sm leading-6 text-gray-300">
      <summary className="cursor-pointer font-bold text-white">메가로드에 들어갈 수 없을 때 · 윙에서 직접 진행하기</summary>
      <p className="mt-3">메가로드는 로그인 후 계정 승인과 이용 권한이 필요합니다. 접근이 안 되면 계정 상태를 확인하세요. 아래 수동 경로로 작업했다면 메가로드 버튼을 눌렀다고 체크하지 말고 실제로 마친 작업만 기록하세요.</p>
      {act <= 2 ? <ol className="mt-3 list-decimal space-y-2 pl-5">
        <li>공급처와 판매·이미지 사용 허락, 재고·원가·배송·반품 조건을 확인하고 원본 상품 URL을 보관합니다. 윙에는 메가로드 카탈로그 수집 기능이 없습니다.</li>
        <li>윙 로그인 → 상품관리 → 상품등록에서 판매할 상품과 맞는 카테고리를 선택합니다. 메가로드를 사용하지 않는 수동 등록에는 메가로드 API 연결이 필요하지 않습니다.</li>
        <li>상품명·옵션·판매가·재고·대표/상세 이미지·상품정보 고시·필수 인증을 실제 자료로 입력합니다. 출고지·반품지·배송비·반품비·출고 소요일을 대조합니다.</li>
        <li>미리보기와 필수 항목 오류를 확인한 후 저장·승인 요청합니다. 상품번호를 기록하고 상품 조회/수정에서 판매 상태와 실제 판매 페이지를 확인합니다.</li>
      </ol> : <ol className="mt-3 list-decimal space-y-2 pl-5">
        <li>윙 로그인 → 주문·배송에서 주문번호를 검색합니다. 조회 기간·주문 상태 필터를 바꾸고 최신 취소·반품 요청과 출고 기한을 먼저 확인합니다.</li>
        <li>주문 확인 후 공급처 원본 URL에서 실제 구매·결제를 별도로 진행합니다. 윙 주문번호와 공급처 주문번호를 연결해 기록합니다.</li>
        <li>문의는 윙 고객문의에서 공개 상품문의와 주문 관련 문의를 나눠 확인합니다. 반품·교환은 주문·배송의 요청 상세에서 처리합니다.</li>
        <li>저장·전송 후 화면을 다시 열어 결과를 확인합니다. 메뉴가 다르면 윙 메뉴 검색이나 판매자 지원에서 작업명과 주문번호로 확인합니다.</li>
      </ol>}
      <div className="mt-3 flex flex-wrap gap-4">
        <a href={wing} target="_blank" rel="noopener noreferrer" className="text-blue-300 underline">쿠팡 윙 열기</a>
        <a href="https://marketplace.coupang.com/register" target="_blank" rel="noopener noreferrer" className="text-blue-300 underline">쿠팡 공식 판매 준비 안내</a>
      </div>
    </details>}
    {act >= 3 && <section aria-label="현재 상황에 맞는 처리 단계" className="rounded-xl border border-amber-400/20 p-4 text-sm leading-6 text-gray-300">
      <h4 className="font-bold text-white">문제가 생겼다면 해당 절차로 이동하세요</h4>
      <p className="mt-2">학습 순서보다 실제 요청의 처리 기한이 우선입니다. 오늘 처리할 건은 윙에서 기한을 확인하고, 미해결 건마다 다음 확인 시각을 기록하세요.</p>
      <div className="mt-3 flex flex-wrap gap-3">{branches.filter(([, id]) => id !== stepId).map(([label, id]) => <a key={id} href={`/start?stage=${id}`} className="rounded-lg border border-white/15 px-3 py-2 text-blue-200 underline">{label}</a>)}</div>
      <p className="mt-3 text-xs text-gray-400">기록 예시: 주문번호 / 공급처 주문번호 / 현재 상태 / 윙 처리 기한 / 다음 확인 시각 / 쿠팡 환불 상태 / 공급처 환불 상태. 실제 개인정보는 이 가이드에 입력하지 말고 접근 권한이 있는 업무 기록에 보관하세요.</p>
    </section>}
  </>;
}
