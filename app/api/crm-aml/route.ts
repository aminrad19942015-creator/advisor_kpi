import {NextRequest,NextResponse} from 'next/server';
import {assertCrmConnectorToken} from '../../../lib/crm-shadow';
import {amlIngest} from '../../../lib/aml-cases';
export const runtime='nodejs';
export async function POST(req:NextRequest){try{assertCrmConnectorToken(req.headers.get('x-crm-connector-token'));return NextResponse.json({ok:true,...await amlIngest(await req.json())});}catch(e:any){return NextResponse.json({ok:false,error:e.message},{status:e.status||500});}}
