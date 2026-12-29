// Scenario model, not an invoice. Quotas are account-wide and dated in sources.
import {writeFile} from 'node:fs/promises';
const sources={checked_at:'2026-10-14',workers:'https://developers.cloudflare.com/workers/platform/pricing/',d1:'https://developers.cloudflare.com/d1/platform/pricing/',r2:'https://developers.cloudflare.com/r2/pricing/'};
const scenarios=[];
for(const requests_day of [10,50,100])for(const stored_bytes_per_mail of [100000,500000,1000000]) {
  const months=12,mail_day=50,requests=requests_day*30,rows_read=requests*8,rows_written=requests;
  const storage_gb_at_year=mail_day*365*stored_bytes_per_mail/1e9;
  const r2_storage_usd=Math.max(0,storage_gb_at_year-10)*.015;
  // 5ms is a disclosed CPU assumption; do not infer it from Worker wall time.
  const cpu_ms=requests*5;
  scenarios.push({requests_day,mail_day_assumption:mail_day,stored_bytes_per_mail_assumption:stored_bytes_per_mail,
    includes:'code query traffic plus R2 storage at one year, retained permanently',excludes:'mail ingestion/cleanup/UI/OTP/D1 storage/backups/other account projects',
    code_requests_month:requests,code_d1_rows_read_month:rows_read,code_d1_rows_written_month:rows_written,
    code_d1_read_daily_free_fraction:requests_day*8/5e6,code_d1_write_daily_free_fraction:requests_day/1e5,
    cpu_ms_per_request_assumption:5,r2_storage_gb_at_year:storage_gb_at_year,r2_standard_storage_monthly_usd_at_year:r2_storage_usd,
    workers_paid_base_and_code_overage_usd:5+Math.max(0,requests-1e7)/1e6*.30+Math.max(0,cpu_ms-3e7)/1e6*.02,
    code_d1_paid_overage_usd:Math.max(0,rows_read-25e9)/1e6*.001+Math.max(0,rows_written-50e6)/1e6,
    days_until_10gb_r2:Math.floor(10e9/(mail_day*stored_bytes_per_mail)),months});
}
const report={sources,warning:'Not total service cost. Permanent retention grows without bound; full workload CPU/memory and shared account consumption remain unverified.',scenarios};
await writeFile('artifacts/tests/cloudflare-cost-scenarios.json',JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify({scenarios:scenarios.length,status:'written'}));
