import {jalaliDate} from './jalali-date';
import {tursoBatch,tursoSelect} from './turso';
export async function ensureAml(){await tursoBatch([{sql:'CREATE TABLE IF NOT EXISTS aml_cases (case_id TEXT PRIMARY KEY, payload JSONB NOT NULL)'},{sql:'CREATE TABLE IF NOT EXISTS aml_case_stage (batch TEXT, seq INTEGER, rows JSONB, PRIMARY KEY(batch,seq))'}]);}
export async function amlIngest(body:any){
 if(body.action==='roster')return {members:await tursoSelect('SELECT name FROM team_members')};
 await ensureAml();
 if(body.action==='start'){return {batchId:crypto.randomUUID()};}
 const batch=String(body.batchId||'');if(!/^[a-f0-9-]{36}$/i.test(batch))throw Error('Invalid batch');
 if(body.action==='chunk'){
  if(!Number.isInteger(body.seq)||body.seq<0||!Array.isArray(body.rows)||body.rows.length>300)throw Error('Invalid chunk');
  await tursoBatch([{sql:'INSERT INTO aml_case_stage(batch,seq,rows) VALUES(?,?,?::text::jsonb) ON CONFLICT(batch,seq) DO UPDATE SET rows=excluded.rows',args:[batch,body.seq,JSON.stringify(body.rows)]}]);return {};
 }
 if(body.action!=='finalize')throw Error('Unknown action');
 const q=await tursoSelect('SELECT COALESCE(SUM(jsonb_array_length(rows)),0) n FROM aml_case_stage WHERE batch=?',[batch]);
 if(Number(q[0].n)!==Number(body.expected)||Number(body.expected)<1)throw Error('Incomplete or empty AML snapshot');
 await tursoBatch([{sql:'BEGIN IMMEDIATE'},{sql:'DELETE FROM aml_cases'},{sql:"INSERT INTO aml_cases SELECT j->>'case_id',j FROM aml_case_stage CROSS JOIN LATERAL jsonb_array_elements(rows) j WHERE batch=?",args:[batch]},{sql:"INSERT INTO dashboard_meta(key,value) VALUES('aml_cases_last_sync_at',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",args:[new Date().toISOString()]},{sql:'DELETE FROM aml_case_stage WHERE batch=?',args:[batch]},{sql:'COMMIT'}]);return {count:Number(body.expected)};
}
export async function getAmlCases(filters:any={},offset=0){
 await ensureAml();const args:any[]=[];let where=' WHERE 1=1';
 const columns:any={advisor:'t.name',teamLead:'t.team_lead',seniorLead:'t.senior_lead',team:'t.team',role:'t.role',queue:"a.payload->>'queue'",status:"a.payload->>'status'",reason:"a.payload->>'status_reason'",title:"a.payload->>'category'",detailAdvisor:'t.name'};
 for(const [key,col] of Object.entries(columns)){const values=Array.isArray(filters[key])?filters[key]:filters[key]?[filters[key]]:[];if(values.length){where+=` AND ${col} IN (${values.map((v:any)=>{args.push(v);return '?'}).join(',')})`;}}

 const start=jalaliDate(filters.dateFrom),end=jalaliDate(filters.dateTo);
 if(start&&end&&start>end)throw Error('تاریخ شروع باید قبل از تاریخ پایان باشد.');
 const entered="((NULLIF(a.payload->>'entered_queue',''))::timestamptz AT TIME ZONE 'Asia/Tehran')::date";
 if(start){where+=' AND '+entered+'>=?::date';args.push(start);}if(end){where+=' AND '+entered+'<=?::date';args.push(end);}
 const metrics:Record<string,string>={total:'TRUE',open:"a.payload->>'state_code'='0'",closed:"a.payload->>'state_code' IN ('1','2')",unchecked:"a.payload->>'state_code'='0' AND REGEXP_REPLACE(a.payload->>'status_reason','[‌[:space:]]+','','g')='بررسینشده'"};
 if(filters.metric){if(!metrics[filters.metric])throw Error('شاخص نامعتبر');where+=' AND ('+metrics[filters.metric]+')';}
 const from=" FROM aml_cases a INNER JOIN team_members t ON REGEXP_REPLACE(TRANSLATE(TRIM(a.payload->>'owner'),'يك','یک'),'[‌ ]+',' ','g')=REGEXP_REPLACE(TRANSLATE(TRIM(t.name),'يك','یک'),'[‌ ]+',' ','g')";
 const counts=await tursoSelect("SELECT COUNT(*) total,COUNT(*) FILTER(WHERE a.payload->>'state_code'='0') open,COUNT(*) FILTER(WHERE a.payload->>'state_code' IN ('1','2')) closed,COUNT(*) FILTER(WHERE a.payload->>'state_code'='2') canceled,COUNT(*) FILTER(WHERE a.payload->>'state_code'='0' AND REGEXP_REPLACE(a.payload->>'status_reason','[‌[:space:]]+','','g')='بررسینشده') unchecked"+from+where,args);
 const advisors=filters.view==='summary'?await tursoSelect("SELECT t.name,t.team_lead,t.senior_lead,t.team,COUNT(*) total,COUNT(*) FILTER(WHERE a.payload->>'state_code'='0') open,COUNT(*) FILTER(WHERE a.payload->>'state_code' IN ('1','2')) closed,COUNT(*) FILTER(WHERE a.payload->>'state_code'='0' AND REGEXP_REPLACE(a.payload->>'status_reason','[‌[:space:]]+','','g')='بررسینشده') unchecked"+from+where+' GROUP BY t.name,t.team_lead,t.senior_lead,t.team ORDER BY COUNT(*) DESC,t.name',args):[];
 const rows=filters.view==='summary'?[]:await tursoSelect("SELECT a.payload || jsonb_build_object('owner',t.name,'team_lead',t.team_lead,'senior_lead',t.senior_lead,'team',t.team,'role',t.role) AS data"+from+where+" ORDER BY a.payload->>'entered_queue' DESC,a.case_id LIMIT 500 OFFSET ?",[...args,Math.max(0,Number(offset)||0)]);
 const meta=await tursoSelect("SELECT value FROM dashboard_meta WHERE key='aml_cases_last_sync_at'");
 const options=await tursoSelect("SELECT DISTINCT a.payload->>'queue' queue,a.payload->>'status' status,a.payload->>'status_reason' reason,a.payload->>'category' title"+from);
 return {advisors,kpis:counts[0],rows:rows.map(r=>r.data),options,lastSync:meta[0]?.value||''};
}

// Aggregate facts only: no case identifiers, customer titles, national IDs or descriptions.
export async function getAmlFacts(){
 const [members,rows,meta]=await Promise.all([
  tursoSelect('SELECT name,team_lead AS "teamLead",senior_lead AS "seniorLead",team,role FROM team_members'),
  tursoSelect(`SELECT a.payload->>'owner' owner,a.payload->>'queue' queue,a.payload->>'status' status,a.payload->>'status_reason' reason,a.payload->>'category' category,a.payload->>'state_code' state,
   ((NULLIF(a.payload->>'entered_queue',''))::timestamptz AT TIME ZONE 'Asia/Tehran')::date::text AS "day",COUNT(*) n
   FROM aml_cases a GROUP BY 1,2,3,4,5,6,7`),
  tursoSelect("SELECT value FROM dashboard_meta WHERE key='aml_cases_last_sync_at'")
 ]);
 return {members,lastSync:meta[0]?.value||'',rows:rows.map(r=>[r.owner,r.queue,r.status,r.reason,r.category,r.state,r.day,Number(r.n)])};
}
