// Use the private bootstrap owner to verify the deployed app. Persist statuses
// and counts only; no cookie, password, address, body, OTP secret or token output.
import {readFile,writeFile} from 'node:fs/promises';
import {nextTotpCode,extractSessionCookie} from './lib/totp.mjs';
const config=JSON.parse(await readFile('artifacts/private/cloudflare-bootstrap.json','utf8'));
const evidence={at:new Date().toISOString(),origin:config.origin,checks:[]};
let cookie='',cookieHeader='',csrf='',failed=false;
async function request(path,{method='GET',body,auth=true,useCsrf=true,expected=200,check}={}) {
  const response=await fetch(config.origin+path,{method,headers:{Origin:config.origin,...(auth&&cookie?{Cookie:cookie}:{}),...(useCsrf&&csrf?{'X-CSRF-Token':csrf}:{}),...(body!==undefined?{'Content-Type':'application/json'}:{})},body:body===undefined?undefined:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(30000)});
  if(path==='/auth/login'&&response.ok){const extracted=extractSessionCookie(response.headers);if(extracted.cookie){cookie=extracted.cookie;cookieHeader=extracted.header;}}
  const data=await response.json();
  const passed=response.status===expected&&(!check||check(data));
  const result={operation:path,http:response.status,passed};
  if(typeof data.error?.code==='string'&&/^[a-z_]+$/.test(data.error.code))result.error=data.error.code;
  if(Array.isArray(data.items))result.count=data.items.length;
  evidence.checks.push(result);if(!passed)failed=true;
  return {response,data};
}
try {
  await request('/health',{auth:false,check:data=>data.status==='ok'});
  await request('/api/v1/mailboxes',{auth:false,expected:401});
  let loginStep=null;
  const factor=config.totp_secret?(loginStep=await nextTotpCode(config.totp_secret),{totp:loginStep.code}):config.totp?{totp:config.totp}:config.recovery_code?{recovery_code:config.recovery_code}:{};
  let login=await request('/auth/login',{method:'POST',auth:false,body:{password:config.owner_password,...factor},check:data=>data.status==='ok'&&typeof data.csrf==='string'});
  if(login.response.status===401&&config.totp_secret&&loginStep!==null) {
    evidence.checks.pop();failed=evidence.checks.some(c=>!c.passed);
    loginStep=await nextTotpCode(config.totp_secret,loginStep.step);
    login=await request('/auth/login',{method:'POST',auth:false,body:{password:config.owner_password,totp:loginStep.code},check:data=>data.status==='ok'&&typeof data.csrf==='string'});
  }
  if(login.response.ok&&typeof login.data.csrf==='string')csrf=login.data.csrf;
  if(login.response.status!==200||!cookie)throw new Error('login_failed');
  const secured=/;\s*Secure/i.test(cookieHeader)&&/;\s*HttpOnly/i.test(cookieHeader)&&/;\s*SameSite=Strict/i.test(cookieHeader);
  evidence.checks.push({operation:'secure_cookie',passed:secured});if(!secured)failed=true;
  await request('/auth/session');
  await request('/api/v1/mailboxes',{check:data=>Array.isArray(data.items)&&data.items.every(row=>['inherit','permanent','days'].includes(row.retention_mode))});
  for(const path of ['/api/v1/outlook/accounts','/api/v1/imap/accounts','/api/v1/url-sources','/api/v1/otp/entries','/api/v1/rules']) await request(path,{check:data=>Array.isArray(data.items)});
  await request('/api/v1/admin/database',{check:data=>data.schema?.ok===true});
  await request('/api/v1/settings',{check:data=>data.mail_ttl_seconds>=180&&data.mail_ttl_seconds<=300&&Array.isArray(data.domains)});
  await request('/api/v1/rules/test',{method:'POST',body:{subject:'Synthetic validation',text:'Your verification code is 654321'},check:data=>data.code==='654321'&&data.saved===false});
  await request('/auth/logout',{method:'POST',useCsrf:false,body:{},expected:403});
} catch {
  failed=true;evidence.checks.push({operation:'validation',passed:false,error:'validation_failed'});
} finally {
  if(cookie) {
    try {
      if(!csrf){const session=await request('/auth/session');if(session.response.ok&&typeof session.data.csrf==='string')csrf=session.data.csrf;}
      if(!csrf)throw new Error('missing_csrf');
      await request('/auth/logout',{method:'POST',body:{}});await request('/auth/session',{expected:401});
    } catch {failed=true;evidence.checks.push({operation:'logout_cleanup',passed:false});}
  }
  evidence.passed=!failed;
  await writeFile('artifacts/tests/application-deployment-validation.json',JSON.stringify(evidence,null,2)+'\n');
  console.log(JSON.stringify(evidence));if(failed)process.exitCode=1;
}
