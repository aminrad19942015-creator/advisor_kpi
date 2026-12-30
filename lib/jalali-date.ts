export function jalaliDate(value:unknown):string|null {
 const text=String(value??'').trim().replace(/[۰-۹]/g,c=>String('۰۱۲۳۴۵۶۷۸۹'.indexOf(c))).replace(/[٠-٩]/g,c=>String('٠١٢٣٤٥٦٧٨٩'.indexOf(c)));
 if(!text)return null;
 const m=/^(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})$/.exec(text);
 if(!m)throw Error('تاریخ شمسی را به صورت ۱۴۰۵/۱۰/۰۹ وارد کنید.');
 const [year,month,day]=m.slice(1).map(Number);
 if(year<1300||year>1600||month<1||month>12||day<1||day>31)throw Error('تاریخ شمسی نامعتبر است.');
 const fmt=new Intl.DateTimeFormat('en-US-u-ca-persian-nu-latn',{timeZone:'UTC',year:'numeric',month:'numeric',day:'numeric'});
 const start=Date.UTC(year+621,2,15);
 for(let i=0;i<380;i++){
  const date=new Date(start+i*86400000),p=Object.fromEntries(fmt.formatToParts(date).map(p=>[p.type,p.value]));
  if(Number(p.year)===year&&Number(p.month)===month&&Number(p.day)===day)return date.toISOString().slice(0,10);
 }
 throw Error('این روز در تقویم شمسی وجود ندارد.');
}
