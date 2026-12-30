'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),{gzipSync,gunzipSync}=require('node:zlib');
function engine(){
 const ctx=vm.createContext({Blob,Response,DecompressionStream,atob});
 vm.runInContext(fs.readFileSync(path.join(__dirname,'../gas/FilterEngine.html'),'utf8').replace(/^<script>\s*|\s*<\/script>\s*$/g,''),ctx);
 return {api:vm.runInContext('ReportEngine',ctx),create:ctx.createInteractiveReportClient};
}
function facts(){return {schema:1,period:'weekly',members:[{name:'A',role:'مشاور',team:'one'}],
 leads:[['A',1,'C','موفق','R','S','','2026-10-25',1],['A',2,'D','عدم پاسخ (۲بار)','R','S','','2026-10-26',null]],
 opps:[['A',1,'OPP','موفق','2026-10-25']],
 calls:[['A',1,'تکمیل فرم شناسایی مضاعف','T8','2026-10-25'],['A',1,'بروز رسانی اطلاعات فرم مشخصات','','2026-10-25'],['A',1,'بروز رسانی اطلاعات مشخصات و تکمیل فرم شناسایی','','2026-10-25'],['A',1,'عادی','','2026-10-26'],['A',1,'عادی','','2026-10-26']],
 tickets:[['A','بسته','موضوع','2026-10-25']]};}
test('browser report preserves AML, repeated calls, attendance, and ticket campaign semantics',()=>{
 const {api}=engine(),f=facts(),r=api.period(f,{});
 assert.equal(r.kpis.aml,3);assert.equal(r.kpis.calls,2);assert.equal(r.kpis.uniqueCalls,1);assert.equal(r.kpis.repeatCalls,1);
 assert.equal(r.kpis.talked,1);assert.equal(r.advisors[0].attendanceDays,1);
 const filtered=api.period(f,{campaign:['missing']});
 assert.equal(filtered.kpis.talked,0);assert.equal(filtered.kpis.calls,0);assert.equal(filtered.kpis.tickets,1);assert.equal(filtered.advisors[0].attendanceDays,0);
 assert.equal(api.period(f,{team:['missing']}).kpis.tickets,0);
});
test('tickets only count current roster members across periods, dimensions, trends and filters',()=>{
 const {api}=engine();
 for(const period of ['daily','weekly','monthly','reportMonth']){
  const f=facts();f.period=period;
  f.tickets.push(['outside','بسته','خارج از تیم','2099-01-01'],['','بسته','بدون مالک','2099-01-02'],[null,'بسته','بدون مالک','2099-01-03']);
  const baseline=api.period(facts());const actual=api.period(f);
  assert.equal(actual.kpis.tickets,1);
  assert.equal(actual.kpis.total,baseline.kpis.total);
  assert.equal(actual.days.includes('2099-01-01'),false);
  assert.equal(actual.dimensions.ticketSubject.some(([label])=>label==='خارج از تیم'),false);
  for(const key of ['trend','teamTrend','unitTrend'])assert.equal(actual[key].reduce((n,r)=>n+r.tickets,0),1);
  for(const filters of [{advisor:['outside']},{team:['missing']},{role:['missing']}])assert.equal(api.period(f,filters).kpis.tickets,0);
  assert.equal(api.period(f,{campaign:['missing']}).kpis.tickets,1);
  // Roster changes, without reimporting tickets, control eligibility.
  f.members.push({name:'outside',team:'two',role:'مشاور'});
  assert.equal(api.period(f).kpis.tickets,2);
  assert.equal(api.period(f,{team:['two']}).kpis.tickets,1);
  f.members=[];
  assert.equal(api.period(f).kpis.tickets,0);
 }
});

test('interactive payload is memory-only, revision-bound, and expires without authoritative heartbeat',async()=>{
 const {create}=engine();let now=1000000;const c=create({now:()=>now});
 const payload={meta:{generatedAt:new Date(now).toISOString()},team:{rows:[{name:'A',role:'مشاور'}]},interactive:{revision:'r1',encoding:'gzip-base64',body:gzipSync(JSON.stringify({periods:{weekly:facts()},open:{members:[],rows:[],sourceStatus:{source:'test'}}})).toString('base64')}};
 assert.equal(await c.seed(payload),true);
 assert.equal(c.read('getFilteredPeriodSummary',['weekly',{campaign:['C']}]).value.kpis.talked,1);
 assert.equal(c.read('getActivityDetails',[]).hit,false);
 assert.equal(c.read('getTeamFilteredSummary',[{search:'%'}]).hit,false);
 now+=90001;assert.equal(c.read('getFilteredPeriodSummary',['weekly',{}]).hit,false);
 c.confirm({available:true,revision:'different',checkedAt:now});assert.equal(c.read('getTeamFilteredSummary',[{}]).hit,false);
 c.confirm({available:true,revision:'r1',checkedAt:now});assert.equal(c.read('getTeamFilteredSummary',[{}]).hit,true);
});
test('large relay results are compressed losslessly and undefined results terminate with a bounded error',()=>{
 const {completionBody}=require('./google-relay-worker'),value={rows:Array.from({length:1000},(_,i)=>({i,text:'متن نمونه'.repeat(40)}))};
 const body=completionBody('id',value);assert.equal(body.value.__transport,'gzip-json-v1');
 assert.deepEqual(JSON.parse(gunzipSync(Buffer.from(body.value.body,'base64'))),value);
 assert.ok(JSON.stringify(body).length<JSON.stringify(value).length/10);
 assert.ok(completionBody('id',undefined).error);
});

test('attendance cards agree with a single advisor and lead type preserves blanks',()=>{
 const {api}=engine();const d={schema:1,period:'monthly',members:[{name:'A',role:'مشاور',team:'one'},{name:'B',role:'مشاور',team:'two'}],leads:[],opps:[],calls:[],tickets:[]};
 for(const [name,day,type,n] of [['A','2026-10-01','حقیقی',5],['A','2026-10-03','',5],['B','2026-10-02','حقوقی',10]])for(let i=0;i<n;i++)d.leads.push([name,d.leads.length+1,'','موفق','','','',day,1,type]);
 const a=api.period(d,{advisor:['A']});assert.equal(a.kpis.closedAvg,a.advisors[0].leadAvg);assert.equal(a.kpis.closedAvg,5);assert.equal(a.kpis.attendanceTotal,2);
 const empty=api.period(d,{leadType:['بدون مقدار']});assert.equal(empty.kpis.closed,5);assert.equal(empty.kpis.closedAvg,5);
 const legal=api.period(d,{leadType:['حقوقی']});assert.equal(legal.kpis.closed,10);assert.equal(legal.advisors.length,1);
});

test('AML aggregate filters retain roster, dates, status and weighted case counts',()=>{
 const {api}=engine();const d={members:[{name:'A',teamLead:'L',seniorLead:'S',team:'1',role:'مشاور'},{name:'B',teamLead:'M',team:'2',role:'راهنما'}],lastSync:'stamp',rows:[['A','Q','Active','بررسی نشده','نوع','0','2026-12-30',4],['A','Q','Resolved','حل شده','نوع','1','2026-12-29',2],['B','R','Canceled','لغو','نوع','2',null,3],['outside','Q','Active','بررسی نشده','نوع','0','2026-12-30',90]]};
 const all=api.aml(d,{});assert.equal(all.kpis.total,9);assert.equal(all.kpis.open,4);assert.equal(all.kpis.unchecked,4);assert.equal(all.kpis.closed,5);assert.equal(all.kpis.open+all.kpis.closed,all.kpis.total);for(const a of all.advisors)assert.equal(a.open+a.closed,a.total);assert.equal(api.aml(d,{metric:'closed'}).kpis.total,5);assert.equal(all.kpis.canceled,3);assert.equal(all.rows.length,0);
 assert.equal(api.aml(d,{advisor:['A']}).kpis.total,6);assert.equal(api.aml(d,{role:['راهنما']}).kpis.total,3);assert.equal(api.aml(d,{queue:['R']}).kpis.total,3);assert.equal(api.aml(d,{status:['Resolved']}).kpis.total,2);assert.equal(api.aml(d,{dateFrom:'۱۴۰۵/۱۰/۰۹',dateTo:'۱۴۰۵/۱۰/۰۹'}).kpis.total,4);assert.throws(()=>api.aml(d,{dateFrom:'1405/10/10',dateTo:'1405/10/09'}));assert.throws(()=>api.aml(d,{dateFrom:'1404/12/30'}));
});
test('AML local summary remains revision-bound, expires, and never serves case details',async()=>{
 const {create}=engine();let now=Date.parse('2026-12-30T12:00:00Z');const client=create({now:()=>now});const aml={members:[],rows:[],lastSync:'stamp'};const payload={team:{rows:[]},meta:{generatedAt:new Date(now).toISOString()},interactive:{revision:'r',encoding:'gzip-base64',body:gzipSync(JSON.stringify({periods:{},open:{},aml})).toString('base64')}};assert.equal(await client.seed(payload),true);assert.equal(client.read('getAmlCases',[{view:'summary'},0]).hit,true);assert.equal(client.read('getAmlCases',[{view:'detail'},0]).hit,false);now+=90001;assert.equal(client.read('getAmlCases',[{view:'summary'},0]).hit,false);client.confirm({available:true,revision:'other',checkedAt:now});assert.equal(client.read('getAmlCases',[{view:'summary'},0]).hit,false);client.confirm({available:true,revision:'r',checkedAt:now});assert.equal(client.read('getAmlCases',[{view:'summary'},0]).hit,true);
});

test('published snapshot defaults match the browser open-lead defaults',()=>{
 const worker=fs.readFileSync(path.join(__dirname,'google-relay-worker.js'),'utf8'),page=fs.readFileSync(path.join(__dirname,'../gas/Scripts.html'),'utf8');const a=/const defaults=(\{[^\n]+\});/.exec(worker),b=/\n\s*open:(\{advisor:[^\n]+\}),/.exec(page);assert.ok(a&&b);const parse=s=>JSON.stringify(vm.runInNewContext('('+s+')'));assert.equal(parse(a[1]),parse(b[1]));
});
