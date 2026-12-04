// 수집된 detail.optionRaw 를 해석기가 실제로 얼마나 읽는지 점검 — node --no-warnings scripts/audit-option-raw.mjs [일수=7]
// 해석 규칙(source-option-raw.ts)은 실제 원본을 보기 전에 만든 것이다. 새 수집분이 쌓이면 이걸로 확인한다:
//   origin 별 건수, 못 읽은(unresolved) 상품의 원본 키와 모양.
import { readFileSync } from 'node:fs';
import { createClient } from '@supabase/supabase-js';
import { resolveSourceOptions } from '../src/lib/megaload/services/source-option-raw.ts';

for (const line of readFileSync('.env.local', 'utf-8').split(/\r?\n/)) { const m = line.match(/^([A-Z_]+)=(.*)$/); if (m) process.env[m[1]] = m[2].trim().replace(/^["']|["']$/g, ''); }
const sb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
const since = new Date(Date.now() - (Number(process.argv[2]) || 7) * 86400000).toISOString();

const shape = (v, d = 0) => {
  if (Array.isArray(v)) return v.length === 0 ? '[]' : '[' + v.length + '× ' + shape(v[0], d + 1) + ']';
  if (v && typeof v === 'object') return d > 2 ? '{…}' : '{' + Object.keys(v).slice(0, 14).map((k) => k + ':' + shape(v[k], d + 1)).join(', ') + '}';
  return typeof v;
};
const by = {}; const unread = []; const samples = {};
for (let f = 0; ; f += 200) {
  const { data, error } = await sb.from('sh_naver_sourcing_products').select('product_no,title,detail').eq('detail_status', 'done').gte('detail_at', since).order('detail_at', { ascending: false }).range(f, f + 199);
  if (error) { console.error(error.message); process.exit(1); }
  for (const x of data) {
    if (!x.detail || x.detail.optionRaw == null) { by['optionRaw 없음(구버전 수집)'] = (by['optionRaw 없음(구버전 수집)'] || 0) + 1; continue; }
    const r = resolveSourceOptions(x.detail);
    const k = r.origin + (r.unresolved ? ' · 못 읽음' : '');
    by[k] = (by[k] || 0) + 1;
    if (r.origin !== 'options' && r.origin !== 'none' && !(samples[r.origin] || []).length) samples[r.origin] = [{ no: x.product_no, title: x.title, options: r.options.slice(0, 6), hintNames: r.hintNames.slice(0, 8) }];
    if (r.unresolved && unread.length < 10) unread.push({ no: x.product_no, title: x.title, raw: shape(x.detail.optionRaw) });
  }
  if (data.length < 200) break;
}
console.log(JSON.stringify({ since, by, samples, unread }, null, 1));
