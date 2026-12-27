// Existing bot keeps the bot token; never expose it or the administrator ID.
const bytes=x=>typeof x==="string"?new TextEncoder().encode(x):x;
async function hmac(key,value){
 const k=await crypto.subtle.importKey("raw",bytes(key),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
 return crypto.subtle.sign("HMAC",k,bytes(value));
}
const hex=x=>Array.from(new Uint8Array(x),v=>v.toString(16).padStart(2,"0")).join("");
export async function verifyExistingBot(raw,env,now=Math.floor(Date.now()/1000)){
 if(typeof raw!=="string"||raw.length>8192||!env.TELEGRAM_BOT_TOKEN||!env.TELEGRAM_ADMIN_ID)return false;
 const fields=new Map();
 for(const [k,v] of new URLSearchParams(raw)){if(fields.has(k)||/[^A-Za-z0-9_]/.test(k))return false;fields.set(k,v);}
 const signature=fields.get("hash");fields.delete("hash");
 if(!/^[0-9a-f]{64}$/.test(signature||""))return false;
 const age=Number(fields.get("auth_date"));
 if(!Number.isSafeInteger(age)||age<now-300||age>now+30)return false;
 const check=[...fields].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([k,v])=>k+"="+v).join("\n");
 const expected=hex(await hmac(await hmac("WebAppData",env.TELEGRAM_BOT_TOKEN),check));
 let diff=0;for(let i=0;i<64;i++)diff|=expected.charCodeAt(i)^signature.charCodeAt(i);
 if(diff)return false;
 try{const u=JSON.parse(fields.get("user")||"null");return Number.isSafeInteger(u?.id)&&String(u.id)===String(env.TELEGRAM_ADMIN_ID);}catch{return false;}
}
export async function verifyMiniRequest(request,env){
 const reject=(status)=>new Response(null,{status,headers:{"Cache-Control":"no-store"}});
 if(request.method!=="POST"||!(request.headers.get("Content-Type")||"").startsWith("application/json"))return reject(405);
 try{const body=await request.text();if(body.length>12000)return reject(413);
 return reject(await verifyExistingBot(JSON.parse(body).initData,env)?204:403);
 }catch{return reject(403);}
}
