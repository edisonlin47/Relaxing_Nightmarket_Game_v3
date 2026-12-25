/* 放鬆一下 授權伺服器（只用 Node.js 內建功能，不需要安裝套件）
   環境變數：ADMIN_USER（預設 admin）、ADMIN_PASSWORD（請務必設定）、PORT（預設 8080）、DATA_FILE（預設 data.json） */
const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const PORT=process.env.PORT||8080;
const ADMIN_USER=process.env.ADMIN_USER||'admin';
const ADMIN_PASSWORD=process.env.ADMIN_PASSWORD||'change-me';
if(ADMIN_PASSWORD==='change-me')console.warn('警告：請設定 ADMIN_PASSWORD');
const DATA=process.env.DATA_FILE||path.join(__dirname,'data.json');
const DAY=864e5;
const TRIAL_DAYS=10, REF_TRIAL_DAYS=17, REF_BONUS=7, ORIG_DAYS=365, PURCHASE_BONUS=30;
const RENEW_WARN=30;
const ALPH='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_FAILS=5, LOCK_MS=6*60*60*1000;   /* 連續失敗 5 次，鎖定 6 小時 */

let db=fs.existsSync(DATA)?JSON.parse(fs.readFileSync(DATA,'utf8')):{devices:{},originals:{},referrals:{},settings:{price:2400},firstBuyerUsed:false};
db.loginFails=db.loginFails||{};
const save=()=>fs.writeFileSync(DATA,JSON.stringify(db,null,2));
save();

function rnd(n){const b=crypto.randomBytes(n);let s='';for(const x of b)s+=ALPH[x%ALPH.length];return s;}
function newOriginalCode(){let c;do{c='O-'+rnd(4)+'-'+rnd(4)+'-'+rnd(4);}while(db.originals[c]);return c;}
function newReferralCode(){let c;do{c='R-'+rnd(4)+'-'+rnd(4);}while(db.referrals[c]);return c;}
function getDevice(token){
  if(!db.devices[token]){db.devices[token]={kind:'trial',expires:Date.now()+TRIAL_DAYS*DAY,revoked:false};save();}
  return db.devices[token];
}
function priceInfo(){return {price:db.settings.price,bonus:PURCHASE_BONUS};}
function buyerReferrals(token){
  return Object.values(db.referrals).filter(r=>r.device&&r.orig&&db.originals[r.orig]&&db.originals[r.orig].device===token);
}

/* 裝置狀態（伺服器時間為準，使用者改手機時間無效） */
function status(token){
  const d=getDevice(token),now=Date.now();
  if(d.revoked)return {state:'revoked'};
  const promos=[];
  const pi=priceInfo();
  if(now<d.expires){
    const daysLeft=Math.ceil((d.expires-now)/DAY);
    if(d.kind==='paid'){
      const used=buyerReferrals(token).length;
      promos.push({type:'info',msg:`推薦好友：你與朋友各得 7 日延長。目前已有 ${used} 位朋友使用介紹碼。`});
      if(daysLeft<=RENEW_WARN)promos.push({type:'renew',msg:`原始序號將於 ${daysLeft} 日後到期。輸入新的購買序號即贈送 ${pi.bonus} 日！`});
    }else{
      promos.push({type:'info',msg:'推薦好友：你與朋友各得 7 日延長！'});
    }
    return {state:d.kind,expires:d.expires,daysLeft,promos};
  }
  return {state:'expired',expires:d.expires,promos:[],
    bonus:{days:pi.bonus,msg:`輸入新的購買序號即贈送 ${pi.bonus} 日！`},
    price:pi.price};
}

/* 啟用：原始序號（購買）或介紹碼（朋友） */
function activate(token,code){
  code=String(code||'').trim().toUpperCase();
  const d=getDevice(token),now=Date.now();
  if(d.revoked)return {err:'此裝置已被停用，請聯絡店家'};
  if(code.startsWith('O-')){
    const o=db.originals[code];
    if(!o)return {err:'原始序號無效'};
    if(o.device)return {err:o.device===token?'此序號已在本裝置啟用':'此序號已綁定其他裝置，無法使用'};
    /* 一年從啟用當天起算；只有正式使用中續購，才接在原到期日後面 */
    const base=(d.kind==='paid'&&d.expires>now)?d.expires:now;
    let exp=base+ORIG_DAYS*DAY;
    let msg='原始序號啟用成功，一年使用期限已開始。';
    exp+=PURCHASE_BONUS*DAY;msg+=`購買即贈送 ${PURCHASE_BONUS} 日！`;
    if(!db.firstBuyerUsed){db.firstBuyerUsed=true;o.firstBonus=true;exp+=REF_BONUS*DAY;msg+='你是第一位購買原始序號的使用者，額外延長 7 日！';}
    d.kind='paid';d.expires=exp;
    o.device=token;o.activatedAt=now;
    save();
    return {ok:true,msg,expires:exp};
  }
  if(code.startsWith('R-')){
    const r=db.referrals[code];
    if(!r)return {err:'介紹碼無效'};
    if(r.device)return {err:r.device===token?'此介紹碼已在本裝置啟用':'此介紹碼已被使用'};
    const o=db.originals[r.orig];
    if(!o||!o.device)return {err:'此介紹碼尚未開通，請聯絡推薦人'};
    if(o.device===token)return {err:'不能使用自己的介紹碼'};
    if(d.kind==='paid'&&now<d.expires)return {err:'你已是正式使用者，不需要介紹碼'};
    d.kind='ref';
    d.expires=Math.max(now+REF_TRIAL_DAYS*DAY,now<d.expires?d.expires:0);
    r.device=token;r.redeemedAt=now;
    const buyer=getDevice(o.device);
    buyer.expires+=REF_BONUS*DAY;               /* 購買者也延長 7 日 */
    save();
    return {ok:true,msg:'介紹碼啟用成功，你獲得 17 日試用！',expires:d.expires};
  }
  return {err:'序號格式不正確'};
}

/* ---------- http ---------- */
const sessions=new Set();
/* 取代理伺服器附加的最後一個 IP（第一個可由使用者偽造） */
function clientIp(req){const parts=String(req.headers['x-forwarded-for']||'').split(',').map(x=>x.trim()).filter(Boolean);return parts.length?parts[parts.length-1]:(req.socket.remoteAddress||'unknown');}
const MIME={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css','.png':'image/png','.webmanifest':'application/manifest+json','.json':'application/json'};
function json(res,code,obj){res.writeHead(code,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(obj));}
function body(req){return new Promise((ok,bad)=>{let s='';req.on('data',c=>{s+=c;if(s.length>1e6)req.destroy();});req.on('end',()=>{try{ok(s?JSON.parse(s):{});}catch(e){bad(e);}});});}
function isAdmin(req){return sessions.has((req.headers.authorization||'').replace('Bearer ',''));}
function file(res,rel){
  const f=path.join(__dirname,rel);
  fs.readFile(f,(e,buf)=>{if(e){res.writeHead(404);return res.end('not found');}res.writeHead(200,{'Content-Type':MIME[path.extname(f)]||'application/octet-stream'});res.end(buf);});
}

http.createServer(async(req,res)=>{
  const url=new URL(req.url,'http://x'),p=url.pathname,m=req.method;
  try{
    if(m==='GET'&&(p==='/'))return res.writeHead(302,{Location:'/game/'}),res.end();
    if(m==='GET'&&p==='/admin.html')return file(res,'admin.html');
    if(m==='GET'&&p.startsWith('/game/')){
      const rel=p==='/game/'?'index.html':p.slice(6);
      if(rel.includes('..'))return res.writeHead(400),res.end();
      return file(res,path.join('public','game',rel));
    }

    if(m==='GET'&&p==='/api/status'){const dv=url.searchParams.get('device');if(!dv)return json(res,400,{err:'裝置錯誤'});return json(res,200,status(dv));}
    if(m==='POST'&&p==='/api/activate'){
      const b=await body(req);if(!b.device)return json(res,400,{err:'裝置錯誤'});
      getDevice(b.device);
      const r=activate(b.device,b.code);
      return r.err?json(res,400,{err:r.err}):json(res,200,r);
    }

    if(p.startsWith('/api/admin/')){
      if(m==='POST'&&p==='/api/admin/login'){
        const b=await body(req);
        const uname=String(b.username||'');
        const ip=clientIp(req);
        const keys=['user:'+uname,'ip:'+ip];
        const now=Date.now();
        /* 帳號或 IP 任一被鎖定，就拒絕登入（即使密碼正確） */
        const locked=keys.map(k=>db.loginFails[k]).filter(r=>r&&r.lockedUntil>now);
        if(locked.length){
          const until=Math.max(...locked.map(r=>r.lockedUntil));
          const mins=Math.ceil((until-now)/60000);
          return json(res,423,{err:`登入失敗次數過多，已暫時鎖定 6 小時，請約 ${mins} 分鐘後再試`});
        }
        if(uname!==ADMIN_USER||b.password!==ADMIN_PASSWORD){
          let worst=0;
          for(const k of keys){
            const rec=db.loginFails[k]||{count:0,lockedUntil:0};
            if(rec.lockedUntil&&rec.lockedUntil<=now){rec.count=0;rec.lockedUntil=0;}
            rec.count+=1;
            if(rec.count>=MAX_FAILS){rec.count=0;rec.lockedUntil=now+LOCK_MS;}
            db.loginFails[k]=rec;
            worst=Math.max(worst,MAX_FAILS-rec.count);
          }
          save();
          const nowLocked=keys.some(k=>db.loginFails[k].lockedUntil>now);
          return json(res,401,{err:nowLocked?'登入失敗次數過多，已暫時鎖定 6 小時':`帳號或密碼錯誤（還可嘗試 ${worst} 次）`});
        }
        keys.forEach(k=>delete db.loginFails[k]);save();
        const t=crypto.randomBytes(16).toString('hex');sessions.add(t);return json(res,200,{token:t});
      }
      if(!isAdmin(req))return json(res,401,{err:'請先登入'});

      if(m==='GET'&&p==='/api/admin/overview'){
        const ds=Object.values(db.devices),now=Date.now();
        return json(res,200,{
          price:db.settings.price,
          originals:Object.keys(db.originals).length,
          activatedOriginals:Object.values(db.originals).filter(o=>o.device).length,
          referrals:Object.keys(db.referrals).length,
          usedReferrals:Object.values(db.referrals).filter(r=>r.device).length,
          trialNow:ds.filter(d=>d.kind==='trial'&&d.expires>now).length,
          refNow:ds.filter(d=>d.kind==='ref'&&d.expires>now).length,
          paidNow:ds.filter(d=>d.kind==='paid'&&d.expires>now).length,
          revoked:ds.filter(d=>d.revoked).length
        });
      }
      if(m==='POST'&&p==='/api/admin/price'){
        const b=await body(req);const v=parseInt(b.price,10);
        if(isNaN(v)||v<0)return json(res,400,{err:'價格不正確'});
        db.settings.price=v;save();return json(res,200,{ok:true});
      }
      if(m==='GET'&&p==='/api/admin/originals'){
        const now=Date.now();
        const list=Object.values(db.originals).sort((a,b)=>b.created-a.created).map(o=>{
          const dv=o.device?db.devices[o.device]:null;
          const expired=dv&&now>=dv.expires;
          return {code:o.code,created:o.created,device:o.device?o.device.slice(0,8):null,activatedAt:o.activatedAt,
            expires:dv?dv.expires:null,state:o.device?(dv.revoked?'已停用':expired?'已到期':'使用中'):'未啟用',
            firstBonus:!!o.firstBonus,
            referrals:Object.values(db.referrals).filter(r=>r.orig===o.code).map(r=>({code:r.code,used:!!r.device,device:r.device?r.device.slice(0,8):null}))};
        });
        return json(res,200,list);
      }
      if(m==='POST'&&p==='/api/admin/originals'){
        const b=await body(req);const cnt=Math.min(100,Math.max(1,parseInt(b.count,10)||1));
        const give=Math.min(20,Math.max(0,parseInt(b.referrals,10)));
        const out=[];
        for(let i=0;i<cnt;i++){
          const oc=newOriginalCode();
          db.originals[oc]={code:oc,created:Date.now(),device:null,activatedAt:null,firstBonus:false};
          const refs=[];
          for(let k=0;k<(isNaN(give)?3:give);k++){const rc=newReferralCode();db.referrals[rc]={code:rc,orig:oc,device:null,redeemedAt:null};refs.push(rc);}
          out.push({original:oc,referrals:refs});
        }
        save();return json(res,200,{items:out});
      }
      if(m==='POST'&&p==='/api/admin/referrals'){
        const b=await body(req);const o=db.originals[b.original];
        if(!o)return json(res,404,{err:'找不到此原始序號'});
        const cnt=Math.min(50,Math.max(1,parseInt(b.count,10)||1));
        const refs=[];
        for(let i=0;i<cnt;i++){const rc=newReferralCode();db.referrals[rc]={code:rc,orig:o.code,device:null,redeemedAt:null};refs.push(rc);}
        save();return json(res,200,{referrals:refs});
      }
      if(m==='POST'&&p==='/api/admin/revoke'){
        const b=await body(req);const dv=db.devices[b.device];
        if(!dv)return json(res,404,{err:'找不到裝置'});
        dv.revoked=true;save();return json(res,200,{ok:true});
      }
      return json(res,404,{err:'not found'});
    }
    res.writeHead(404);res.end('not found');
  }catch(e){json(res,500,{err:'伺服器錯誤'});}
}).listen(PORT,()=>console.log('授權伺服器已啟動 http://localhost:'+PORT+' 遊戲 /game/ 後台 /admin.html'));
