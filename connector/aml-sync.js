const fs=require('fs');
const path=require('path');
const {chromium}=require('playwright');
const {loadCrmConfig}=require('./config-client');
const {writeSnapshot}=require('./local-backup');
const { uploadDatasets } = require('./upload-client');
require('dotenv').config({path:path.join(__dirname,'.env.local')});

let CRM_ORIGIN='https://mxrm.emofid.com';
let CRM_API_PREFIX='/api/data/v9.0';
const shadowUrl=process.env.DASHBOARD_API_URL||'https://tdsqkxyqmebyufcmskkm.supabase.co/functions/v1/connector-api/crm-shadow';
const API_URL=process.env.DASHBOARD_AML_API_URL||'http://127.0.0.1:3012/api/crm-aml';
const username=(process.env.CRM_USERNAME||'').trim();
const password=process.env.CRM_PASSWORD||'';
const connectorToken=process.env.CRM_CONNECTOR_TOKEN;
if(!username||!password||!connectorToken){console.error('Missing connector credentials/config in .env.local');process.exit(1);}

const runtimeDir=path.join(__dirname,'runtime');
const profileDir = path.join(runtimeDir, 'browser-profile-activity');
fs.mkdirSync(runtimeDir,{recursive:true});

function formatted(row,field){return row[field+'@OData.Community.Display.V1.FormattedValue']??row[field]??null;}
function normalizeFa(v){return String(v??'').replace(/ي/g,'ی').replace(/ك/g,'ک').replace(/\s+/g,' ').trim();}
function iranActivityRanges(){
  const offsetMs=3.5*3600*1000,nowUtc=Date.now(),nowIran=new Date(nowUtc+offsetMs);
  const y=nowIran.getUTCFullYear(),m=nowIran.getUTCMonth(),d=nowIran.getUTCDate();
  const hh=nowIran.getUTCHours(),mm=nowIran.getUTCMinutes(),ss=nowIran.getUTCSeconds(),ms=nowIran.getUTCMilliseconds();
  const todayMidnight=Date.UTC(y,m,d)-offsetMs;
  const dailyOffsetDays=nowIran.getUTCDay()===6?3:1; // Saturday report uses Wednesday; otherwise previous calendar day.
  const dailyStart=todayMidnight-dailyOffsetDays*86400000;
  return {
    daily:{start:new Date(dailyStart).toISOString(),end:new Date(dailyStart+86400000).toISOString()},
    weekly:{start:new Date(nowUtc-7*86400000).toISOString(),end:new Date(nowUtc).toISOString()},
    monthly:{start:new Date(Date.UTC(y,m-1,d,hh,mm,ss,ms)-offsetMs).toISOString(),end:new Date(nowUtc).toISOString()}
  };
}

async function authenticate(page){
  console.log('Checking CRM session...');
  await page.goto(CRM_ORIGIN+'/',{waitUntil:'domcontentloaded',timeout:60000});
  if(page.url().includes('adfs.emofid.com')){
    console.log('CRM session expired. ADFS login required.');
    const u=page.locator('#userNameInput');await u.waitFor({state:'visible',timeout:30000});await u.fill(username);
    const submit=page.locator('#submitButton');
    if(await submit.isVisible().catch(()=>false)) await submit.click(); else await u.press('Enter');
    const p=page.locator('#passwordInput');await p.waitFor({state:'visible',timeout:30000});await p.fill(password);
    await Promise.all([
      page.waitForURL(url=>url.hostname==='mxrm.emofid.com',{timeout:120000}),
      (async()=>{if(await submit.isVisible().catch(()=>false)) await submit.click(); else await p.press('Enter');})()
    ]);
    console.log('ADFS login completed.');
  }else console.log('Existing CRM session found.');
  await page.waitForTimeout(2500);
  const probe=await page.evaluate(async apiPrefix=>{const r=await fetch(apiPrefix+'/WhoAmI',{signal:AbortSignal.timeout(90000),credentials:'include',headers:{Accept:'application/json'}});return r.status;},CRM_API_PREFIX);
  if(probe!==200) throw new Error('WhoAmI failed HTTP '+probe);
  console.log('CRM authentication validated.');
}

async function fetchPaged(page,label,url){
  const all=[];let n=0;
  while(url){
    const result=await page.evaluate(async requestUrl=>{
      const r=await fetch(requestUrl,{signal:AbortSignal.timeout(90000),credentials:'include',headers:{Accept:'application/json',Prefer:'odata.include-annotations="OData.Community.Display.V1.FormattedValue"'}});
      return {status:r.status,text:await r.text()};
    },url);
    if(result.status!==200) throw new Error(label+' CRM read failed HTTP '+result.status+': '+result.text.slice(0,700));
    const data=JSON.parse(result.text),rows=data.value||[];all.push(...rows);n++;
    console.log(label+' page '+n+': '+rows.length+' - total '+all.length);
    if(data['@odata.nextLink']){const u=new URL(data['@odata.nextLink']);url=u.pathname+u.search;}else url=null;
  }
  return all;
}


async function fetchIncidentMap(page,ids,label,caseEntity='incidents'){
  const map=new Map();
  const unique=[...new Set(ids.filter(Boolean).map(x=>String(x).toLowerCase()))];
  for(let i=0;i<unique.length;i+=35){
    const part=unique.slice(i,i+35);
    const filter=part.map(id=>'incidentid eq '+id).join(' or ');
    const select=[
      'incidentid','title','_ms_contactreasonid_value','_ms_actualcontactreasonid_value','_ownerid_value',
      'resolveby','statuscode','ms_customertypecode','description','caseorigincode','ticketnumber',
      'ms_nationalnumber','modifiedon','_modifiedby_value','createdon','_createdby_value'
    ].join(',');
    const rows=await fetchPaged(page,label+' cases '+(Math.floor(i/35)+1),
      CRM_API_PREFIX+'/'+caseEntity+'?$select='+select+'&$filter='+encodeURIComponent(filter));
    for(const row of rows) map.set(String(row.incidentid||'').toLowerCase(),row);
  }
  return map;
}

async function fetchTickets(page,range,label,ticketConfig){
  const qSelect=['queueitemid','title','_queueid_value','_objectid_value','_workerid_value','enteredon','modifiedon'].join(',');
  const dateField=String(ticketConfig?.dateField||'modifiedon');
  const queueEntity=String(ticketConfig?.queueEntity||'queueitems');
  const caseEntity=String(ticketConfig?.caseEntity||'incidents');
  const allowedQueues=new Set((ticketConfig?.queues||[]).map(normalizeFa));
  const allowedTopics=new Set((ticketConfig?.topics||[]).map(normalizeFa));
  const excludedStatuses=new Set((ticketConfig?.excludedStatuses||[]).map(normalizeFa));
  const allowedRanks=new Set((ticketConfig?.customerRanks||[]).map(normalizeFa));
  const qFilter=`${dateField} ge ${range.start} and ${dateField} lt ${range.end}`;
  const queueRows=await fetchPaged(page,label+' queue items',
    CRM_API_PREFIX+'/'+queueEntity+'?$select='+qSelect+'&$filter='+encodeURIComponent(qFilter));

  const queueFiltered=queueRows.filter(r=>allowedQueues.has(normalizeFa(formatted(r,'_queueid_value'))));
  console.log(label+' allowed queue rows:',queueFiltered.length);

  const incidentMap=await fetchIncidentMap(page,queueFiltered.map(r=>r._objectid_value),label,caseEntity);
  const out=[];

  for(const q of queueFiltered){
    const incident=incidentMap.get(String(q._objectid_value||'').toLowerCase());
    if(!incident) continue;

    const contactTopic=formatted(incident,'_ms_contactreasonid_value');
    const mainSubject=formatted(incident,'_ms_actualcontactreasonid_value');
    const status=formatted(incident,'statuscode');
    const rank=formatted(incident,'ms_customertypecode');

    if(!(allowedTopics.has(normalizeFa(contactTopic))||allowedTopics.has(normalizeFa(mainSubject)))) continue;
    if(excludedStatuses.has(normalizeFa(status))) continue;
    if(!allowedRanks.has(normalizeFa(rank))) continue;

    out.push({
      queue_item_id:q.queueitemid??null,
      title:q.title??incident.title??null,
      contact_topic:contactTopic,
      main_subject:mainSubject,
      owner:formatted(incident,'_ownerid_value'),
      worked_by:formatted(q,'_workerid_value'),
      resolve_by:incident.resolveby??null,
      entered_queue:q.enteredon??null,
      status_reason:status,
      customer_rank:rank,
      description:incident.description??null,
      origin:formatted(incident,'caseorigincode'),
      case_number:incident.ticketnumber??null,
      national_id:incident.ms_nationalnumber??null,
      type:'Case',
      closed_at:q.modifiedon??null,
      modified_on:q.modifiedon??null,
      modified_by:formatted(incident,'_modifiedby_value'),
      created_on:incident.createdon??null,
      created_by:formatted(incident,'_createdby_value')
    });
  }
  console.log(label+' filtered tickets:',out.length);
  return out;
}

async function upload(datasets,range){
  const expected=Object.fromEntries(Object.entries(datasets).map(([dataset,rows])=>[dataset,rows.length]));
  return uploadDatasets({
    url:API_URL,
    token:connectorToken,
    datasets,
    finalize:{expected,sourceCheckedAt:new Date().toISOString(),range},
    label:'Dashboard tickets API'
  });
}

(async()=>{
const context=await chromium.launchPersistentContext(profileDir,{channel:'msedge',headless:true});const page=context.pages()[0]||await context.newPage();
try{
const config=await loadCrmConfig(connectorToken);CRM_ORIGIN=config.crmOrigin||CRM_ORIGIN;await authenticate(page);
const titles=['تکمیل فرم شناسایی مضاعف','بروز رسانی اطلاعات فرم مشخصات','بروز رسانی اطلاعات مشخصات و تکمیل فرم شناسایی'];
async function post(body){const r=await fetch(API_URL,{method:'POST',headers:{'content-type':'application/json','x-crm-connector-token':connectorToken},body:JSON.stringify(body),signal:AbortSignal.timeout(90000)});const d=await r.json();if(!r.ok||!d.ok)throw Error(d.error||'AML publish failed');return d;}
const {members}=await post({action:'roster'});const ownerKey=v=>normalizeFa(v).replace(/[\\s\\u200c]/g,'');const canonicalOwners=new Map(members.map(p=>[ownerKey(p.name),p.name]));const names=new Set(canonicalOwners.keys());const users=await fetchPaged(page,'AML owner directory',CRM_API_PREFIX+'/systemusers?$select=systemuserid,fullname');const owners=users.filter(u=>names.has(ownerKey(u.fullname))).map(u=>u.systemuserid);if(!owners.length)throw Error('No Admin roster members matched CRM owners');console.log('AML matched roster owners',owners.length);
const escape=v=>String(v).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/"/g,'&quot;');
const found=[];
for(let pageNo=1;pageNo<=100;pageNo++){
const xml=`<fetch count="5000" page="${pageNo}"><entity name="queueitem"><attribute name="queueitemid"/><attribute name="title"/><attribute name="enteredon"/><attribute name="queueid"/><attribute name="statecode"/><attribute name="workerid"/><order attribute="enteredon" descending="true"/><order attribute="queueitemid"/><filter type="or">${titles.map(t=>`<condition attribute="title" operator="like" value="%${escape(t)}%"/>`).join('')}</filter><link-entity name="incident" from="incidentid" to="objectid" alias="c"><attribute name="incidentid"/><attribute name="ownerid"/><attribute name="statecode"/><attribute name="statuscode"/><attribute name="ticketnumber"/><attribute name="ms_nationalnumber"/><attribute name="createdon"/><filter><condition attribute="ownerid" operator="in">${owners.map(id=>`<value>${id}</value>`).join('')}</condition></filter></link-entity><link-entity name="systemuser" from="systemuserid" to="workerid" link-type="outer" alias="w"><attribute name="businessunitid"/></link-entity></entity></fetch>`;
const part=await fetchPaged(page,'AML case queues '+pageNo,CRM_API_PREFIX+'/queueitems?fetchXml='+encodeURIComponent(xml));found.push(...part);if(part.length<5000)break;if(pageNo===100)throw Error('AML paging safety limit reached; refusing partial snapshot');}
const unique=new Map();for(const q of found){const id=q['c.incidentid'];if(!id)throw Error('Missing AML case identifier');if(unique.has(id))continue;unique.set(id,{case_id:id,title:q.title,category:titles.find(t=>normalizeFa(q.title).includes(normalizeFa(t)))||q.title,owner:canonicalOwners.get(ownerKey(formatted(q,'c.ownerid')))||formatted(q,'c.ownerid'),state_code:String(q['c.statecode']),status:formatted(q,'c.statecode'),queue_status:formatted(q,'statecode'),status_reason:formatted(q,'c.statuscode'),case_number:q['c.ticketnumber'],national_id:q['c.ms_nationalnumber'],created_on:q['c.createdon'],entered_queue:q.enteredon,queue:formatted(q,'_queueid_value')||formatted(q,'queueid'),worked_by:formatted(q,'_workerid_value')||formatted(q,'workerid'),business_unit:formatted(q,'w.businessunitid')});}
const rows=[...unique.values()];
writeSnapshot('aml_cases',rows,{source:'crm',scope:'all matching cases; latest queue per case'});

const {batchId}=await post({action:'start'});for(let i=0;i<rows.length;i+=300)await post({action:'chunk',batchId,seq:i/300,rows:rows.slice(i,i+300)});await post({action:'finalize',batchId,expected:rows.length});
fs.writeFileSync(path.join(runtimeDir,'last-aml-sync.json'),JSON.stringify({status:'success',finishedAt:new Date().toISOString(),rows:rows.length}));console.log('AML_CASES_SYNC_SUCCESS',rows.length);
}catch(e){console.error(e.message);process.exitCode=1;}finally{await context.close();}})();