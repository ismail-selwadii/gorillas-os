/* =====================================================================
   Gorillas AgencyOS — LIVE layer
   Replaces browser storage with the Supabase database, adds real sign-in,
   invitations and user management. Loaded after the main app script.
   Without a filled config.js the app keeps running in local demo mode.
   ===================================================================== */
(function(){
  const CFG = window.AGENCY_LIVE_CONFIG;
  if(!CFG || !CFG.url || /YOUR_/.test(CFG.url)){ return; }                  // not configured → local demo mode
  if(/^#sign=/.test(location.hash||'')){ return; }                           // a client signing a contract: no login, the page talks to the contract-sign function
  const EL=(ar, en)=>typeof window.EL==='function' ? window.EL(ar, en) : ar, ES=x=>typeof window.ES==='function' ? window.ES(x) : esc(x), EV=x=>typeof window.EV==='function' ? window.EV(x) : esc(x);
  if(!window.supabase){ const r=document.getElementById('root'); if(r) r.innerHTML=('<div style="padding:40px;text-align:center;font-family:Tajawal,sans-serif;direction:rtl">'+EL('تعذّر تحميل مكتبة الاتصال بقاعدة البيانات — تحقق من الإنترنت. نحاول من جديد تلقائياً…','The connection to the database could not be loaded — check the internet. Trying again by itself…')+'</div>'); if(window.pageAgain) pageAgain(); return; }
  const sb = window.supabase.createClient(CFG.url, CFG.anonKey, {auth:{persistSession:true, autoRefreshToken:true, detectSessionInUrl:true}});
  const LIVE = window.AGENCY_LIVE = {sb, profile:null, profiles:[], invites:[], cache:{}, meta:new Set(), snap:{}, queue:{}, pending:0, lastInput:Date.now(), authMode:'login', needPassword:false, msg:'', err:''};
  const urlHash = location.hash || '';
  if(/type=(invite|recovery|magiclink|signup)/.test(urlHash)) LIVE.needPassword = true;

  /* ---------- collections ---------- */
  const SINGLE = new Set(['chats','notifprefs','bonusRuns','closes','capHistory','finSettings','freelancerPaid','leadSettings','incentiveRuns','payrollRuns']);
  const NEWEST_FIRST = new Set(['audit','notifications','comments','campaignChanges','contentbank']);
  const SPLIT = {
    team:       {to:'salaries',   keys:['monthlySalary','settlement'], canWrite:()=>can('seeSalaries')},
    finSettings:{to:'finPrivate', keys:['revenueTarget','cashOnHand','collectionRate','budget','varianceThreshold','marginFloor','safetyGoal','hireFund','past','debts','cards','bonusBudget','salesCommissionPct','commissionScope','accounts','incentivePct','leaderIncentivePct'], canWrite:()=>can('approveExpense')},
  };
  LIVE.hidden = SPLIT.finSettings.keys;      // the page asks before it stores one of these
  const STATE_KEY = {team:'team', clients:'clients', bookings:'bookings', chats:'chats', metrics:'metrics', posts:'posts', files:'files', leads:'leads', complaints:'complaints', notifications:'notifications', comments:'comments', audit:'audit', escalations:'escalations', contentbank:'contentBank', notifprefs:'notifPrefs', compensation:'compensation', kpi:'kpiEvents', templates:'templates', invoices:'invoices', discounts:'discountRequests', campaigns:'campaignReports',
    expenses:'expenses', leaves:'leaves', checkins:'checkins', reviews:'reviews', bonusRuns:'bonusRuns', risks:'risks', accessGrants:'accessGrants', surveys:'surveys', closes:'closes', capHistory:'capHistory', finSettings:'finSettings', freelancerPaid:'freelancerPaid', jobs:'jobs', candidates:'candidates', churnLog:'churnLog', campaignChanges:'campaignChanges', extras:'extras', leadSettings:'leadSettings',
    ledger:'ledger', bankLines:'bankLines', incentiveRuns:'incentiveRuns', incentives:'incentives', deals:'deals', payrollRuns:'payrollRuns'};
  /* which records of one kind are stored now, by name only: a file is compared with what is there and not with what this screen last heard */
  LIVE.ids = async c => { const out=[]; for(let i=0;;i+=1000){ const {data, error}=await sb.from('records').select('id').eq('collection',c).order('id').range(i, i+999); if(error) return null; out.push(...data.map(r=>r.id)); if(data.length<1000) return out; } };
  /* one of the records there is only one of, as it is stored at this moment: the page has it before it changes it, and reads it again afterwards */
  LIVE.fresh = async c => { if(LIVE.pending>0) return true; const {data, error}=await sb.from('records').select('data').eq('collection',c).eq('id','__obj__').maybeSingle(); if(error) return false; if(LIVE.pending>0 || !data) return true; const text=JSON.stringify(data.data); (LIVE.snap[c]||(LIVE.snap[c]=new Map())).set('__obj__', text); if(c==='finPrivate') Object.assign(STATE.finSettings, JSON.parse(text)); else STATE[STATE_KEY[c]]=JSON.parse(text); return true; };
  LIVE.role = ()=> LIVE.profile ? LIVE.profile.role : null;
  LIVE.isAdmin = ()=> !!(LIVE.profile && LIVE.profile.is_admin && LIVE.profile.active);
  const coll = key => String(key).replace(/^agency_/,'');
  const hash = s => { let h=5381; for(let i=0;i<s.length;i++) h=((h<<5)+h+s.charCodeAt(i))|0; return (h>>>0).toString(36); };
  const pick = (o,ks)=>{ const r={}; ks.forEach(k=>{ if(o && o[k]!==undefined) r[k]=o[k]; }); return r; };
  const omit = (o,ks)=>{ const r=Object.assign({},o); ks.forEach(k=>delete r[k]); return r; };
  const cidOf = (c,item)=> c==='clients' ? item.id : (item.clientId || null);
  const midOf = (c,item)=> c==='team' ? item.id : (item.memberId || null);

  function toast(text, bad){ if(typeof showToast==='function') return showToast(text, bad); console.log(text); }
  LIVE.toast = toast;

  /* ---------- read everything this user is allowed to see (RLS filters on the server) ---------- */
  async function prefetch(){
    const all=[], since=rtCount; let from=0; const step=1000;
    while(true){
      const {data, error} = await sb.from('records').select('collection,id,data,seq,updated_at').order('seq',{ascending:true}).range(from, from+step-1);
      if(error) throw error;
      all.push(...data); if(data.length<step) break; from+=step;
    }
    const cache={}; all.forEach(r=>{ (cache[r.collection]=cache[r.collection]||[]).push(r); });
    rtKeep(cache, since);
    LIVE.cache = cache;
    const m = await sb.from('collections_meta').select('collection');
    LIVE.meta = new Set((m.data||[]).map(x=>x.collection));
  }
  LIVE.prefetch = prefetch;
  function rowsToValue(c){
    const rows = (LIVE.cache[c]||[]).slice();
    if(SINGLE.has(c)){ const r=rows.find(x=>x.id==='__obj__'); return r? r.data : null; }
    if(NEWEST_FIRST.has(c)) rows.sort((a,b)=>b.seq-a.seq); else rows.sort((a,b)=>a.seq-b.seq);
    return rows.map(r=>r.data);
  }
  function mergeSplit(c, value){
    const sp=SPLIT[c]; if(!sp) return value;
    const priv = LIVE.cache[sp.to]||[];
    if(SINGLE.has(c)){ const p=priv.find(r=>r.id==='__obj__'); return p? Object.assign({}, value, p.data) : value; }
    const byId={}; priv.forEach(r=>byId[r.id]=r.data);
    return value.map(it=> byId[it.id]? Object.assign({}, it, byId[it.id]) : it);
  }
  function setSnapFromCache(c){
    const sp=SPLIT[c], m=new Map();
    (LIVE.cache[c]||[]).forEach(r=>m.set(r.id, JSON.stringify(r.data)));
    LIVE.snap[c]=m;
    if(sp){ const pm=new Map(); (LIVE.cache[sp.to]||[]).forEach(r=>pm.set(r.id, JSON.stringify(r.data))); LIVE.snap[sp.to]=pm; }
  }

  /* ---------- write only what changed ---------- */
  function withIds(c, arr){
    const seen={};
    return arr.map(it=>{
      if(it && typeof it==='object' && it.id!=null) return {id:String(it.id), item:it};
      const h='h_'+hash(JSON.stringify(it)); seen[h]=(seen[h]||0)+1; return {id:h+'_'+seen[h], item:it};
    });
  }
  /* The page fills the empty places of a customer file whenever somebody looks at it (G: growth, AD: the ads log). That is not an edit (GA-042): it was written back at the next save of any other file, over what a colleague had stored since.
     The stored row gets the same filling on a copy. What comes out as the page has it was only looked at and stays as it is stored, so an edit is written without it and a file without an edit is not written */
  const plain = v => JSON.stringify(v, (k,x)=> x && typeof x==='object' && !Array.isArray(x) ? Object.keys(x).sort().reduce((o,q)=>{ o[q]=x[q]; return o; },{}) : x);
  function asEdited(c, was, now){
    if(c!=='clients' || !was || JSON.stringify(now)===was) return now;
    const raw=JSON.parse(was), seen=JSON.parse(was), out=Object.assign({}, now);
    if(typeof G==='function') G(seen); if(typeof AD==='function') AD(seen);
    Object.keys(seen).forEach(k=>{ if(plain(seen[k])===plain(raw[k]) || plain(seen[k])!==plain(now[k])) return; if(k in raw) out[k]=raw[k]; else delete out[k]; });
    return out;
  }
  /* The same in three more lists (GA-044, GA-045). The page fills in an uploaded file and the settings of finance while it opens, and the database gives back the names inside a row in its own order. So one save rewrote every older file, the private part of the settings of finance and every salary, over what a colleague stored since. Two rows that say the same once the page has filled them in are the same row. */
  const ALIKE = {salaries: r=>r, finSettings: finFull, finPrivate: finFull,
    files: f=>{ if(f.approved===undefined) f.approved=false; if(!f.version) f.version='V1'; if(f.stageKey===undefined) f.stageKey=null; if(!f.name) f.name=f.title||'ملف'; return f; }};
  function finFull(v){
    const D=JSON.parse(JSON.stringify(FIN_DEFAULTS)), o=Object.assign({}, D, v), eh=o.effortHours||{};
    ['budget','packagePrices','weeklyHours','bonusTargets'].forEach(k=>{ o[k]=Object.assign({}, D[k], o[k]||{}); });
    o.effortHours=D.effortHours; Object.keys(eh).forEach(k=>{ o.effortHours[k]=Object.assign({}, o.effortHours[k]||{}, eh[k]||{}); });
    if(!Array.isArray(o.offers)) o.offers=D.offers; return o;
  }
  const same = (c, was, now) => was===JSON.stringify(now) || !!(was && ALIKE[c] && plain(ALIKE[c](JSON.parse(was)))===plain(ALIKE[c](JSON.parse(JSON.stringify(now)))));
  async function writeRows(c, rows, done){ /* rows: [{id,data}] ; inserts new, updates existing. done: the ids that are stored now */
    const snap = LIVE.snap[c] || (LIVE.snap[c]=new Map());
    rows = rows.map(r=>({id:r.id, data:asEdited(c, snap.get(r.id), r.data)}));
    const changed = rows.filter(r=>!same(c, snap.get(r.id), r.data) || !done.add(r.id)), at = LIVE.heard ? LIVE.heard() : 0;
    const ins = changed.filter(r=>!snap.has(r.id)), upd = changed.filter(r=>snap.has(r.id));
    let failed=0;
    for(let i=0;i<ins.length;i+=300){
      const chunk=ins.slice(i,i+300).map(r=>({collection:c, id:r.id, data:r.data, client_id:cidOf(c,r.data), member_id:midOf(c,r.data)}));
      const {error}=await sb.from('records').insert(chunk);
      if(error){
        if(/duplicate key/i.test(error.message)){ for(const r of ins.slice(i,i+300)){ const u=await sb.from('records').update({data:r.data, client_id:cidOf(c,r.data), member_id:midOf(c,r.data)}).eq('collection',c).eq('id',r.id); if(u.error) failed++; else { snap.set(r.id, JSON.stringify(r.data)); done.add(r.id); } } }
        else { failed+=chunk.length; console.warn('insert', c, error.message); }
      } else chunk.forEach(r=>{ snap.set(r.id, JSON.stringify(r.data)); done.add(r.id); });
    }
    await Promise.all(upd.map(async r=>{
      const {error, count}=await sb.from('records').update({data:r.data, client_id:cidOf(c,r.data), member_id:midOf(c,r.data)},{count:'exact'}).eq('collection',c).eq('id',r.id);
      if(error || count===0){ failed++; console.warn('update', c, r.id, error?error.message:'no permission'); }
      else { snap.set(r.id, JSON.stringify(r.data)); done.add(r.id); if(LIVE.wrote) LIVE.wrote(c, r.id, r.data, at); }
    }));
    return failed;
  }
  async function deleteRows(c, ids){
    const snap = LIVE.snap[c], gone=[...ids].filter(id=>snap && snap.has(id)); if(!gone.length) return 0;
    const {error}=await sb.from('records').delete().eq('collection',c).in('id',gone);
    if(error){ console.warn('delete', c, error.message); return gone.length; }
    gone.forEach(id=>{ snap.delete(id); LIVE.waiting.forEach(p=>{ if(p.c===c) p.gone.delete(id); }); }); return 0;
  }
  /* What a save stores is decided when he saves, not when its turn comes (GA-056). The page hands over its whole list each time. A list that waited, or that was being stored while a colleague's change arrived, was compared with what was known by then:
     a request that came in meanwhile was not on the list and was deleted, and a colleague's change was written over with the older copy on the list. Now each save carries only what he changed since the last one, and what he took off the list himself.
     LIVE.sent: what was handed over and is not stored yet (null = to be deleted). LIVE.waiting: the saves whose turn has not come; what could not be stored goes along with them, as before */
  LIVE.sent = {}; LIVE.waiting = new Set(); LIVE.saves = 0;
  function plan(c, rows, whole){
    const snap = LIVE.snap[c] || (LIVE.snap[c]=new Map()), sent = LIVE.sent[c] || (LIVE.sent[c]=new Map()), text = new Map(rows.map(r=>[r.id, JSON.stringify(r.data)]));
    const mine = new Set(rows.filter(r=> sent.has(r.id) ? sent.get(r.id)!==text.get(r.id) : !same(c, snap.get(r.id), asEdited(c, snap.get(r.id), r.data))).map(r=>r.id));
    const gone = new Set(whole ? [...snap.keys(), ...[...sent.keys()].filter(id=>sent.get(id)!==null)].filter(id=>!text.has(id)) : []);
    mine.forEach(id=>sent.set(id, text.get(id))); gone.forEach(id=>sent.set(id, null));
    const p = {c, rows, text, mine, gone}; LIVE.waiting.add(p); return p;
  }
  function plansOf(c, value){
    const sp=SPLIT[c], priv = sp && sp.canWrite();
    if(SINGLE.has(c)) return [plan(c, [{id:'__obj__', data: sp? omit(value||{}, sp.keys) : (value||{})}])].concat(priv ? plan(sp.to, [{id:'__obj__', data:pick(value||{}, sp.keys)}]) : []);
    const list = withIds(c, Array.isArray(value)?value:[]);
    return [plan(c, list.map(x=>({id:x.id, data: sp? omit(x.item, sp.keys) : x.item})), true)]
      .concat(priv ? plan(sp.to, list.map(x=>({id:x.id, data:pick(x.item, sp.keys)})).filter(x=>Object.keys(x.data).length)) : []);
  }
  async function store(p){
    const sent = LIVE.sent[p.c], done = new Set(); LIVE.waiting.delete(p);
    try{ return await writeRows(p.c, p.rows.filter(r=>p.mine.has(r.id)), done) + await deleteRows(p.c, p.gone); }
    finally{
      p.mine.forEach(id=>{ if(sent.get(id)===p.text.get(id)) sent.delete(id); if(!done.has(id)) LIVE.waiting.forEach(w=>{ if(w.c===p.c) w.mine.add(id); }); });
      p.gone.forEach(id=>{ if(sent.get(id)===null) sent.delete(id); });
    }
  }
  async function syncCollection(c, plans){
    let failed=0; for(const p of plans) failed += await store(p);
    if(!LIVE.meta.has(c) && !failed){ LIVE.meta.add(c); sb.from('collections_meta').insert({collection:c}).then(()=>{}); }
    return failed;
  }
  window.storage = {
    get: async (key)=>{
      const c=coll(key);
      if(!LIVE.cache[c] || !LIVE.cache[c].length){
        if(!LIVE.meta.has(c)) throw new Error('nokey');
        const empty = SINGLE.has(c)? {} : [];
        setSnapFromCache(c); return {value: JSON.stringify(mergeSplit(c, empty))};
      }
      setSnapFromCache(c);
      let v=rowsToValue(c); if(v==null) v = SINGLE.has(c)? {} : [];
      return {value: JSON.stringify(mergeSplit(c, v))};
    },
    set: async (key, value)=>{
      const c=coll(key); let v; try{ v=JSON.parse(value); }catch(e){ return {ok:false}; }
      let plans; try{ plans=plansOf(c, v); }catch(e){ console.error(e); toast(EL('⚠️ تعذّر الحفظ: ','⚠️ Could not save: ')+(e.message||e), true); return {ok:false}; }
      LIVE.pending++; LIVE.saves++;
      const prev = LIVE.queue[c] || Promise.resolve();
      const job = prev.then(()=>syncCollection(c, plans)).then(failed=>{
        if(failed) toast(EL('⚠️ لم يُحفظ جزء من التعديل — ليس من صلاحيتك أو انقطع الاتصال','⚠️ A part of the change was not saved — you do not have the permission, or the connection was lost'), true);
      }).catch(e=>{ console.error(e); toast(EL('⚠️ تعذّر الحفظ: ','⚠️ Could not save: ')+(e.message||e), true); }).finally(()=>{ plans.forEach(p=>LIVE.waiting.delete(p)); LIVE.pending--; });
      LIVE.queue[c]=job; return {ok:true};
    },
    remove: async ()=>({ok:true}),
  };

  /* ---------- live mode adjustments to the app ---------- */
  window.seedTeam = ()=>[]; window.seedClients = ()=>[]; window.seedBookings = ()=>[]; window.seedLeads = ()=>[];

  /* ---------- auth ---------- */
  async function loadProfile(){
    const {data:{user}} = await sb.auth.getUser(); if(!user) return null;
    const {data, error} = await sb.from('profiles').select('*').eq('user_id', user.id).maybeSingle();
    if(error) throw error;
    LIVE.user=user; LIVE.profile=data; return data;
  }
  async function enter(){
    const p = LIVE.profile;
    if(!p || !p.role || !p.active){ STATE.view='login'; LIVE.authMode='pending'; STATE.loaded=true; render(); return; }
    if(LIVE.needPassword || !p.password_set){ STATE.view='login'; LIVE.authMode='setpass'; STATE.loaded=true; render(); return; }
    STATE.myPerms = (p.perms && typeof p.perms==='object') ? p.perms : {};
    STATE.isAdmin = !!p.is_admin;
    STATE.loaded=false; render();
    await prefetch();
    if(p.role==='client'){
      STATE.currentRole='client'; STATE.currentMemberId=null; STATE.currentMember=null; STATE.clientPortalTab='dashboard';
    } else {
      STATE.currentRole=p.role; STATE.currentMemberId=p.member_id||null;
      STATE.currentMember={id:p.member_id||null, name:p.display_name||LIVE.user.email, email:LIVE.user.email, role:p.role};
      STATE.adminTab=myHome();
    }
    STATE.view='loading';                                  // keep the loading screen while data arrives
    filled=false; await loadAll(); filled=true;
    if(p.role==='client'){
      const c=STATE.clients.find(x=>x.id===p.client_id);
      if(!c){ STATE.view='login'; LIVE.authMode='pending'; LIVE.err='لم يُربط حسابك بعميل بعد — تواصل مع الوكالة.'; }
      else { STATE.clientSession=c; STATE.view='client'; }
    } else {
      STATE.view='admin';
      const m=STATE.team.find(x=>x.id===p.member_id); if(m) STATE.currentMember.name=m.name;
      logAudit(null,'تسجيل دخول', ROLES[p.role].label);
      startRealtime();
    }
    render();
  }
  /* Arabic wording for the auth errors people actually meet */
  const ADD_USER_HINT='أضفه يدوياً: Supabase ← Authentication ← Users ← Add user ← Create new user (بريده + كلمة مرور مؤقتة + Auto Confirm User)، ثم أعطه كلمة المرور المؤقتة؛ النظام يطلب منه اختيار كلمة مرور خاصة عند أول دخول.';
  function authErr(m){
    m=String(m||'');
    if(/Invalid login/i.test(m)) return 'البريد أو كلمة المرور غير صحيحة.';
    if(/banned/i.test(m)) return 'حسابك موقوف — تواصل مع أدمن النظام.';
    if(/not authori[sz]ed/i.test(m)) return 'خدمة البريد غير مربوطة بعد، فلم يُرسل الرابط. '+ADD_USER_HINT;
    if(/rate limit|too many/i.test(m)) return 'تجاوزنا عدد رسائل البريد المسموح خلال الساعة. حاول لاحقاً، أو '+ADD_USER_HINT;
    if(/security purposes|only request this after/i.test(m)) return 'انتظر دقيقة قبل طلب رابط جديد.';
    if(/Email not confirmed/i.test(m)) return 'البريد غير مؤكَّد بعد. افتح رابط التأكيد من بريدك، أو فعّل Auto Confirm للمستخدم من لوحة Supabase.';
    if(/should be different|same.password/i.test(m)) return 'اختر كلمة مرور مختلفة عن السابقة.';
    if(/Password should|weak.password|at least/i.test(m)) return 'كلمة المرور ضعيفة — استخدم 8 أحرف على الأقل مع أرقام وحروف.';
    if(/Failed to fetch|NetworkError|Load failed/i.test(m)) return 'لا يوجد اتصال بقاعدة البيانات. تأكد من الإنترنت، أو أن مشروع Supabase غير متوقف.';
    return m;
  }
  window.liveLogin = async function(){
    const email=(document.getElementById('lv-email')||{}).value||'', pass=(document.getElementById('lv-pass')||{}).value||'';
    LIVE.err=''; LIVE.msg='';
    if(!email || !pass){ LIVE.err='اكتب البريد وكلمة المرور.'; render(); return; }
    const {error}=await sb.auth.signInWithPassword({email:email.trim(), password:pass});
    if(error){ LIVE.err = authErr(error.message); render(); return; }
    await loadProfile(); await enter();
  };
  window.liveMagic = async function(){
    const email=((document.getElementById('lv-email')||{}).value||'').trim();
    if(!email){ LIVE.err='اكتب بريدك أولاً.'; render(); return; }
    const {error}=await sb.auth.signInWithOtp({email, options:{shouldCreateUser:false, emailRedirectTo:location.origin+location.pathname}});   /* only existing accounts */
    LIVE.err = error? (/signups? not allowed|not found|otp_disabled/i.test(error.message)?'لا يوجد حساب بهذا البريد — الحسابات ينشئها أدمن النظام.':authErr(error.message)) : '';
    LIVE.msg = error? '' : 'إذا كان البريد مسجّلاً أرسلنا له رابط دخول — افتحه من الجهاز نفسه. لم يصلك؟ اطلب من الأدمن كلمة مرور مؤقتة جديدة.'; render();
  };
  window.liveSetPassword = async function(){
    const a=(document.getElementById('lv-new1')||{}).value||'', b=(document.getElementById('lv-new2')||{}).value||'';
    if(a.length<8){ LIVE.err='كلمة المرور 8 أحرف على الأقل.'; render(); return; }
    if(a!==b){ LIVE.err='كلمتا المرور غير متطابقتين.'; render(); return; }
    const {error}=await sb.auth.updateUser({password:a});
    if(error){ LIVE.err=authErr(error.message); render(); return; }
    await sb.rpc('mark_password_set'); LIVE.needPassword=false; history.replaceState(null,'',location.pathname);
    await loadProfile(); LIVE.err=''; await enter();
  };
  window.liveLogout = async function(){ await sb.auth.signOut(); location.href = location.pathname; };
  window.logout = window.liveLogout;
  window.renderLogin = function(){
    const mode=LIVE.authMode, msg=LIVE.msg?`<div class="ready-box" style="margin:10px 0;">${esc(LIVE.msg)}</div>`:'', err=LIVE.err?`<div class="critical-box" style="margin:10px 0; padding:10px;">${esc(LIVE.err)}</div>`:'';
    let body='';
    const offAcc = LIVE.profile && LIVE.profile.role && !LIVE.profile.active;
    if(mode==='pending') body=`<h2 style="margin:0 0 8px;">${offAcc?EL('حسابك موقوف','Your account is stopped'):EL('حسابك بانتظار التفعيل','Your account is waiting to be turned on')}</h2><p style="color:#67707f;">${offAcc?EL('أُوقف دخولك للنظام. إن كنت تعتقد أن هذا خطأ فتواصل مع أدمن النظام.','Your sign-in was stopped. If you think this is a mistake, contact the system admin.'):EL('سجّلت الدخول بنجاح، لكن أدمن النظام لم يحدد صلاحيتك بعد.','You signed in, but the system admin has not set your permissions yet.')}</p>${err}<button class="btn btn-ghost" onclick="liveLogout()">${EL('خروج','Sign out')}</button>`;
    else if(mode==='setpass') body=`<h2 style="margin:0 0 8px;">${EL('اختر كلمة مرورك','Choose your password')}</h2><p style="color:#67707f;">${EL('أول دخول — اختر كلمة مرور خاصة بك (8 أحرف على الأقل).','First sign-in — choose a password of your own (at least 8 characters).')}</p>${err}
      <div class="field"><label>${EL('كلمة المرور الجديدة','New password')}</label><input id="lv-new1" type="password" autocomplete="new-password"/></div>
      <div class="field"><label>${EL('تأكيد كلمة المرور','Confirm the password')}</label><input id="lv-new2" type="password" autocomplete="new-password"/></div>
      <button class="btn btn-primary" style="width:100%;" onclick="liveSetPassword()">${EL('حفظ والدخول','Save and sign in')}</button>`;
    else body=`<h2>${EL('تسجيل الدخول','Sign in')}</h2><p class="lead">${EL('للفريق والعملاء — كل شخص يرى ما تسمح به صلاحيته فقط.','For the team and the clients — everybody sees only what his permissions allow.')}</p>${err}${msg}
      <div class="field"><label>${EL('البريد الإلكتروني','Email')}</label><input id="lv-email" type="email" autocomplete="username" dir="ltr"/></div>
      <div class="field"><label>${EL('كلمة المرور','Password')}</label><input id="lv-pass" type="password" autocomplete="current-password" dir="ltr" onkeydown="if(event.key==='Enter') liveLogin()"/></div>
      <button class="btn btn-primary" style="width:100%;" onclick="liveLogin()">${EL('دخول','Sign in')}</button>
      <button class="btn btn-ghost" style="width:100%; margin-top:8px;" onclick="liveMagic()">${EL('نسيت كلمة المرور؟','Forgot your password?')}</button>
      <p class="hint" style="text-align:center;">${EL('الحسابات ينشئها أدمن النظام — أول دخول بكلمة المرور المؤقتة التي وصلتك، وبعدها تختار كلمة مرور خاصة بك.','The system admin creates the accounts — sign in the first time with the temporary password you were given, then choose your own.')}</p>`;
    const mark = `<div class="brand-mark"><svg viewBox="0 0 100 100" style="width:26px; height:26px;"><circle cx="54" cy="50" r="42" fill="#0f1a2b"/><circle cx="54" cy="50" r="25" fill="none" stroke="#f4c025" stroke-width="6"/><circle cx="54" cy="50" r="9" fill="#f4c025"/><path d="M12,26 L50,50 L12,74 A45 45 0 0 1 12 26 Z" fill="#ffffff"/></svg></div>`;
    return `<div class="login-shell">${window.feat&&feat('english')?gxLangBtn():''}<div class="login-card single" style="direction:inherit;">
      <div class="login-brand">${mark}<div><b>Gorillas AgencyOS</b><span>${EL('نظام تشغيل الوكالة','Agency operating system')}</span></div></div>${body}</div></div>`;
  };

  /* ---------- users & permissions (admin only — lives in Settings) ----------
     accounts are created by the "admin-users" service (temporary password, no e-mail needed);
     permissions are saved on the person's profile and enforced by the database itself */
  const roleLabel = r => r==='client' ? 'عميل (بوابة العميل)' : ((ROLES[r]||{}).label || r || '—');
  async function loadUsers(){
    const [p,i]=await Promise.all([sb.from('profiles').select('*').order('created_at'), sb.from('invites').select('*').order('created_at')]);
    LIVE.profiles=p.data||[]; LIVE.invites=i.data||[]; LIVE.usersLoaded=true; render();
  }
  LIVE.loadUsers = loadUsers;
  async function callAdmin(action, payload){
    try{
      const {data, error} = await sb.functions.invoke('admin-users', {body:Object.assign({action}, payload||{})});
      if(error){
        let body=null; try{ if(error.context && typeof error.context.json==='function') body=await error.context.json(); }catch(e){}
        return {ok:false, code:(body&&body.error)||(error.name==='FunctionsHttpError'?'http':'network'), message:(body&&body.message)||error.message||''};
      }
      return Object.assign({ok:true}, data||{});
    }catch(e){ return {ok:false, code:'network', message:e.message||String(e)}; }
  }
  LIVE.callAdmin = callAdmin;
  const FN_ERR = {admin_only:'هذا الإجراء لأدمن النظام فقط.', not_signed_in:'انتهت جلستك — سجّل الدخول من جديد.', bad_email:'البريد غير صحيح.',
    weak_password:'كلمة المرور المؤقتة 8 أحرف على الأقل.', bad_role:'اختر الوظيفة.', client_required:'اختر العميل.', is_admin:'هذا بريد أدمن النظام.',
    not_on_self:'لا يمكن تنفيذ هذا على حسابك.', not_on_admin:'لا يمكن تنفيذ هذا على حساب الأدمن.', not_found:'المستخدم غير موجود.'};
  function fnErr(r){
    if(FN_ERR[r.code]) return FN_ERR[r.code];
    if(r.code==='auth') return /already|registered|exists/i.test(r.message)?'هذا البريد مسجّل مسبقاً.':authErr(r.message);
    if(r.code==='network' || r.code==='http') return 'خدمة الحسابات غير متاحة الآن — تأكد من الإنترنت وحاول بعد دقيقة.'+(r.message?' ('+r.message+')':'');
    return r.message || r.code || 'خطأ غير معروف';
  }
  function newDraft(){ return {name:'', email:'', role:'account_manager', member:'__new__', client:'', pass:genTempPass(), perms:{}}; }
  window.renderUsersAdmin = function(){
    if(!LIVE.isAdmin()) return `<div class="empty"><div class="big">🔒</div>${EL('المستخدمون والصلاحيات لأدمن النظام فقط.','Only the system admin can see users and permissions.')}</div>`;
    if(!LIVE.usersLoaded){ loadUsers(); return `<div class="empty">${EL('...جارِ تحميل المستخدمين','...Loading the users')}</div>`; }
    const d = LIVE.draft = LIVE.draft || newDraft(), me = LIVE.user.id;
    const list = LIVE.profiles.slice().sort((a,b)=>(a.user_id===me?-1:(b.user_id===me?1:0)) || ((a.active?0:1)-(b.active?0:1)) || String(a.display_name||a.email||'').localeCompare(String(b.display_name||b.email||''),'ar'));
    const accepted = new Set(list.map(p=>(p.email||'').toLowerCase()));
    const waiting = LIVE.invites.filter(i=>!accepted.has((i.email||'').toLowerCase()));
    const staffOpts = sel => `<option value="__new__" ${sel==='__new__'?'selected':''}>${EL('➕ ملف موظف جديد باسمه','➕ A new employee file under this name')}</option>${STATE.team.filter(m=>m.active!==false).map(m=>`<option value="${esc(m.id)}" ${sel===m.id?'selected':''}>${esc(m.name)} — ${esc(deptLabel(m.role))}</option>`).join('')}`;
    const clientOpts = sel => `<option value="">${EL('— اختر العميل —','— Choose the client —')}</option>${STATE.clients.map(c=>`<option value="${esc(c.id)}" ${sel===c.id?'selected':''}>${esc(c.company)}</option>`).join('')}`;
    const roleOpts = sel => jobOpts().concat([['client','عميل (بوابة العميل)']]).map(([k,v])=>`<option value="${k}" ${sel===k?'selected':''}>${esc(v)}</option>`).join('');
    const active = list.filter(p=>p.active && p.role).length;
    return `${LIVE.cred?credBoxHTML(LIVE.cred, 'liveHideCred()'):''}
    ${adminOnlyCardHTML()}
    <div class="card"><h3>${EL('➕ إنشاء مستخدم','➕ Create a user')}</h3>
      <div class="form-grid">
        <div class="field"><label>${EL('الاسم','Name')}</label><input id="lu-name" value="${esc(d.name)}" oninput="AGENCY_LIVE.draft.name=this.value"/></div>
        <div class="field"><label>${EL('البريد الإلكتروني','Email')}</label><input id="lu-email" type="email" dir="ltr" autocomplete="off" value="${esc(d.email)}" oninput="AGENCY_LIVE.draft.email=this.value" onchange="liveDraftEmail(this.value)"/></div>
        <div class="field"><label>${EL('الوظيفة','Job')}</label><select id="lu-role" onchange="liveDraftRole(this.value)">${roleOpts(d.role)}</select></div>
        ${d.role==='client'
          ? `<div class="field"><label>${EL('العميل','Client')}</label><select id="lu-client" onchange="AGENCY_LIVE.draft.client=this.value">${clientOpts(d.client)}</select></div>`
          : `<div class="field"><label>${EL('ملف الموظف','Employee file')}</label><select id="lu-member" onchange="AGENCY_LIVE.draft.member=this.value">${staffOpts(d.member)}</select></div>`}
        <div class="field"><label>${EL('كلمة المرور المؤقتة','Temporary password')}</label><div class="nc-inline"><input id="lu-pass" dir="ltr" autocomplete="off" value="${esc(d.pass)}" oninput="AGENCY_LIVE.draft.pass=this.value" style="flex:1; min-width:0;"/><button class="btn btn-sm btn-ghost" type="button" onclick="liveNewPass()" title="${EL('توليد كلمة مرور جديدة','Make a new password')}">🎲</button></div></div>
      </div>
      ${d.role==='client'?'':`<div class="nc-group" style="margin-top:4px;">${EL('صلاحياته — جاهزة حسب الوظيفة، فعّل أو أوقف ما تريد','Permissions — ready by job, turn on or off what you want')}</div>${permEditorHTML(d.role, d.perms, k=>`liveDraftPerm('${k}', this.checked)`)}`}
      <button class="btn" style="margin-top:14px;" ${LIVE.busy?'disabled':''} onclick="liveCreateUser()">${LIVE.busy?EL('...جارِ الإنشاء','...Creating'):EL('إنشاء الحساب','Create the account')}</button>
      <p class="hint">${EL('يدخل الشخص بالبريد وكلمة المرور المؤقتة، والنظام يطلب منه اختيار كلمة مرور خاصة به أول مرة. لا يحتاج إلى أي رسالة بريد.','The person signs in with the email and the temporary password, and the system asks for a new password the first time. No email has to be sent.')}</p></div>
    <div class="section-title">${EL('الحسابات ','Accounts ')}<span class="count">${active}${EL(' نشط من ',' active of ')}${list.length}</span></div>
    ${list.map(p=>acctCard(p)).join('')}
    ${waiting.length?`<div class="card"><h3>${EL('⏳ دعوات قديمة بالبريد لم تُقبل (','⏳ Old email invitations that were not accepted (')}${waiting.length})</h3><p class="hint" style="margin-top:0;">${EL('الطريقة الجديدة أسهل: أنشئ الحساب من فوق بكلمة مرور مؤقتة، والدعوة القديمة تُحذف تلقائياً.','The new way is easier: create the account above with a temporary password, and the old invitation is deleted automatically.')}</p>
      ${waiting.map(i=>`<div class="acct-actions" style="margin-top:6px;"><b>${esc(i.display_name||'—')}</b><span class="acct-sub" dir="ltr" style="margin:0;">${esc(i.email)}</span><span class="badge internal">${esc(roleLabel(i.role))}</span><button class="btn btn-sm btn-danger-ghost" onclick="liveCancelInvite('${esc(i.email)}')">${EL('إلغاء','Cancel')}</button></div>`).join('')}</div>`:''}
    <div class="card"><h3>${EL('💾 نسخة احتياطية','💾 Backup copy')}</h3><p class="hint" style="margin-top:0;">${EL('قاعدة البيانات تُنسخ تلقائياً لدى Supabase. يمكنك أيضاً تنزيل نسخة كاملة بصيغة JSON في أي وقت.','Supabase copies the database automatically. You can also download a full copy as JSON at any time.')}</p><button class="btn btn-sm btn-ghost" onclick="liveExport()">${EL('⬇️ تنزيل نسخة كاملة','⬇️ Download a full copy')}</button></div>`;
  };
  function acctCard(p){
    const me = p.user_id===LIVE.user.id, role=p.role, off=!p.active;
    const name = esc(p.display_name || (p.email||'').split('@')[0] || '—');
    if(me || p.is_admin){
      const ownJob = `<select onchange="liveSetRole('${p.user_id}', this.value)" aria-label="${EL('مسماك الوظيفي','Your job title')}">${jobOpts().map(([k,v])=>`<option value="${k}" ${role===k?'selected':''}>${esc(v)}</option>`).join('')}</select>`;
      const ownLink = `<select onchange="liveSetLink('${p.user_id}','member_id', this.value)" aria-label="${EL('ملفك في الفريق','Your file in the team')}"><option value="">${p.member_id?EL('— بدون ملف موظف —','— No employee file —'):EL('⚠️ اربط حسابك بملفك في الفريق','⚠️ Link your account to your file in the team')}</option>${STATE.team.filter(m=>m.active!==false).map(m=>`<option value="${esc(m.id)}" ${p.member_id===m.id?'selected':''}>${esc(m.name)} — ${esc(deptLabel(m.role))}</option>`).join('')}</select>`;
      return `<div class="acct-card me"><div class="acct-head"><div><div class="acct-name">${name} <span class="badge client-visible">${EL('🛡️ أدمن النظام','🛡️ System admin')}${me?EL(' (أنت)',' (You)'):''}</span> ${role?`<span class="badge internal">${esc(roleLabel(role))}</span>`:''}</div>
        <div class="acct-sub"><span dir="ltr">${esc(p.email||'')}</span>${p.member_id?EL(' · مرتبط بـ: ',' · Linked to: ')+esc(memberName(p.member_id)):''}</div></div></div>
        <p class="hint" style="margin-bottom:0;">${EL('كل الصلاحيات مفتوحة لك مهما كان مسماك الوظيفي. صفة «أدمن النظام» لا تنتقل إلى حساب آخر، ولا يمكن إيقاف حسابك.','You have every permission whatever your job title is. “System admin” does not move to another account, and your account cannot be stopped.')}</p>
        ${me?`<div class="acct-actions"><span class="hint" style="margin:0;">${EL('مسماك الوظيفي:','Your job title:')}</span>${ownJob}<span class="hint" style="margin:0;">${EL('ملفك في الفريق:','Your file in the team:')}</span>${ownLink}</div>`:''}</div>`;
    }
    const ov = p.perms||{}, n = role && role!=='client' ? permChangedCount(role, ov) : 0;
    const linked = role==='client' ? ((STATE.clients.find(c=>c.id===p.client_id)||{}).company || '') : (p.member_id ? memberName(p.member_id) : '');
    const status = !role ? ('<span class="badge internal">'+EL('بلا صلاحية','No permission')+'</span>') : (off ? ('<span class="badge risk">'+EL('موقوف','Stopped')+'</span>') : (p.password_set ? ('<span class="badge client-visible">'+EL('نشط','Active')+'</span>') : ('<span class="badge internal">'+EL('بانتظار أول دخول','Waiting for the first sign-in')+'</span>')));
    const roleSel = `<select onchange="liveSetRole('${p.user_id}', this.value)" aria-label="${EL('الوظيفة','Job')}">${!role?('<option value="" selected>'+EL('— بلا صلاحية —','— No permission —')+'</option>'):''}${jobOpts().concat([['client',EL('عميل (بوابة العميل)','Client (client portal)')]]).map(([k,v])=>`<option value="${k}" ${role===k?'selected':''}>${esc(v)}</option>`).join('')}</select>`;
    const linkSel = role==='client'
      ? `<select onchange="liveSetLink('${p.user_id}','client_id', this.value)" aria-label="${EL('العميل','Client')}"><option value="">${linked?'':'⚠️ '}${EL('اختر العميل','Choose the client')}</option>${STATE.clients.map(c=>`<option value="${esc(c.id)}" ${p.client_id===c.id?'selected':''}>${esc(c.company)}</option>`).join('')}</select>`
      : (role && !p.member_id ? `<select onchange="liveSetLink('${p.user_id}','member_id', this.value)" aria-label="${EL('ملف الموظف','Employee file')}"><option value="">${EL('⚠️ اربطه بملف موظف','⚠️ Link to an employee file')}</option>${STATE.team.filter(m=>m.active!==false).map(m=>`<option value="${esc(m.id)}">${esc(m.name)} — ${esc(deptLabel(m.role))}</option>`).join('')}</select>` : '');
    const reset = LIVE.resetFor===p.user_id ? `<div class="gate-box" style="margin-top:10px;"><p class="hint" style="margin:0 0 6px; font-weight:700;">${EL('كلمة مرور مؤقتة جديدة — يغيّرها عند أول دخول','New temporary password — changed at the first sign-in')}</p>
      <div class="nc-inline"><input id="lu-rp-${p.user_id}" dir="ltr" value="${esc(LIVE.resetPass||'')}" style="flex:1; min-width:0;"/><button class="btn btn-sm" ${LIVE.busy?'disabled':''} onclick="liveConfirmReset('${p.user_id}')">${EL('حفظ','Save')}</button><button class="btn btn-sm btn-ghost" onclick="liveCancelReset()">${EL('إلغاء','Cancel')}</button></div></div>` : '';
    return `<div class="acct-card ${off||!role?'off':''}"><div class="acct-head"><div>
        <div class="acct-name">${name} ${role?`<span class="badge internal">${esc(roleLabel(role))}</span>`:''} ${status} ${n?`<span class="badge internal">${n}${EL(' صلاحية معدّلة',' permission changed')}</span>`:''}</div>
        <div class="acct-sub"><span dir="ltr">${esc(p.email||'')}</span>${linked?EL(' · مرتبط بـ: ',' · Linked to: ')+esc(linked):''}</div></div></div>
      ${role && role!=='client' ? fold('lu-perm-'+p.user_id, EL('🔑 الصلاحيات','🔑 Permissions')+(n?` — ${n}${EL(' معدّلة',' changed')}`:''), permEditorHTML(role, ov, k=>`liveSetPerm('${p.user_id}','${k}', this.checked)`) + (n?`<button class="btn btn-sm btn-ghost" style="margin-top:10px;" onclick="liveResetPerms('${p.user_id}')">${EL('↺ رجوع لصلاحيات الوظيفة','↺ Back to the job\'s permissions')}</button>`:'')) : ''}
      <div class="acct-actions">${roleSel}${linkSel}
        ${role?`<button class="btn btn-sm btn-ghost" onclick="liveStartReset('${p.user_id}')">${EL('🔑 كلمة مرور مؤقتة جديدة','🔑 New temporary password')}</button>`:''}
        <button class="btn btn-sm ${off?'':'btn-danger-ghost'}" ${LIVE.busy?'disabled':''} onclick="liveToggleActive('${p.user_id}', ${off})">${off?EL('إعادة التفعيل','Turn on again'):EL('إيقاف الدخول','Stop sign-in')}</button></div>
      ${reset}</div>`;
  }
  async function updateProfile(uidv, patch){
    const {data, error}=await sb.from('profiles').update(patch).eq('user_id', uidv).select('user_id');
    if(error) return error.message;
    if(!data || !data.length) return 'لا تملك صلاحية تعديل هذا الحساب.';
    const p=LIVE.profiles.find(x=>x.user_id===uidv); if(p) Object.assign(p, patch);
    return null;
  }
  const PERM_LABEL = k=>{ for(const g of PERM_GROUPS) for(const it of g.items) if(it[0]===k) return it[1]; return k; };
  window.liveDraftRole = function(v){ const d=LIVE.draft; d.role=v; d.perms={}; render(); };
  window.liveDraftPerm = function(k, val){ const d=LIVE.draft; d.perms=nextPerms(d.role, d.perms, k, val); render(); };
  /* typing an e-mail that already belongs to a team member links the account to that member */
  window.liveDraftEmail = function(v){ const d=LIVE.draft, e=String(v||'').trim().toLowerCase(); d.email=v;
    const m=e && STATE.team.find(x=>(x.email||'').toLowerCase()===e);
    if(m && d.role!=='client' && (d.member==='__new__' || !d.member)){ d.member=m.id; const n=document.getElementById('lu-name'); if(n && !n.value.trim()){ d.name=m.name; } setTimeout(render, 0); } };
  window.liveNewPass = function(){ LIVE.draft.pass=genTempPass(); render(); };
  window.liveHideCred = function(){ LIVE.cred=null; STATE._credMsg=''; render(); };
  window.liveCreateUser = async function(){
    if(LIVE.busy) return;
    const d=LIVE.draft||newDraft(), g=id=>((document.getElementById(id)||{}).value||'');
    d.name=g('lu-name')||d.name; d.email=g('lu-email')||d.email; d.pass=g('lu-pass')||d.pass;
    const name=(d.name||'').trim(), email=(d.email||'').trim().toLowerCase(), pass=(d.pass||'').trim();
    if(!name){ alert(EL('اكتب الاسم.','Write the name.')); return; }
    if(!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)){ alert(EL('اكتب بريداً صحيحاً.','Write a correct email.')); return; }
    if(pass.length<8){ alert(EL('كلمة المرور المؤقتة 8 أحرف على الأقل.','The temporary password has at least 8 characters.')); return; }
    const old=LIVE.profiles.find(p=>(p.email||'').toLowerCase()===email);
    if(old && old.is_admin){ alert(EL('هذا بريد أدمن النظام.','This is the system admin\'s email.')); return; }
    if(old && !confirm(EL('هذا البريد له حساب مسبقاً.\nتحديث وظيفته وصلاحياته وإعطاؤه كلمة المرور المؤقتة الجديدة؟','This email already has an account. Update its job and permissions and give it the new temporary password?'))) return;
    let member_id=null, client_id=null, newMember=null;
    if(d.role==='client'){ client_id=d.client||g('lu-client'); if(!client_id){ alert(EL('اختر العميل — أضفه أولاً من «العملاء».','Choose the client — add him first in “Clients”.')); return; } }
    else {
      member_id = d.member || g('lu-member') || '__new__';
      if(member_id==='__new__'){
        const same=STATE.team.find(m=>(m.email||'').toLowerCase()===email);
        if(same) member_id=same.id; else { newMember=makeMember({name, role:d.role, email}); member_id=newMember.id; }
      }
    }
    LIVE.busy=true; render();
    if(newMember){ STATE.team.push(newMember); saveTeam(); }
    const r = await callAdmin('create', {email, password:pass, display_name:name, role:d.role, member_id, client_id, perms: d.role==='client'?{}:(d.perms||{})});
    LIVE.busy=false;
    if(!r.ok){
      if(newMember){ STATE.team=STATE.team.filter(m=>m.id!==newMember.id); saveTeam(); }
      alert(EL('⚠️ لم يُنشأ الحساب: ','⚠️ The account was not created: ')+fnErr(r)); render(); return;
    }
    logAudit(null, r.existed?'تحديث حساب مستخدم':'إنشاء مستخدم', `${name} — ${roleLabel(d.role)}`);
    const mem=newMember||STATE.team.find(m=>m.id===member_id)||{};
    LIVE.cred={name, email, pass, phone:mem.phone||'', title:r.existed?'تم تحديث الحساب':'تم إنشاء الحساب'};
    LIVE.draft=null; await loadUsers(); try{ window.scrollTo({top:0}); }catch(e){}
  };
  window.liveSetPerm = async function(uidv, k, val){
    const p=LIVE.profiles.find(x=>x.user_id===uidv); if(!p) return;
    const perms=nextPerms(p.role, p.perms||{}, k, val), err=await updateProfile(uidv, {perms});
    if(err) toast(EL('تعذّر الحفظ: ','Could not save: ')+err, true);
    else { logAudit(null,'تعديل صلاحية مستخدم', `${p.display_name||p.email}: ${PERM_LABEL(k)} ${val?'✔ تشغيل':'✖ إيقاف'}`); toast(EL('✅ حُفظت — تُطبَّق عنده خلال دقيقة','✅ Saved — it works on his side within a minute')); }
    render();
  };
  window.liveResetPerms = async function(uidv){
    const p=LIVE.profiles.find(x=>x.user_id===uidv); if(!p) return;
    const err=await updateProfile(uidv, {perms:{}});
    if(err) toast(EL('تعذّر الحفظ: ','Could not save: ')+err, true); else { logAudit(null,'رجوع لصلاحيات الوظيفة', p.display_name||p.email); toast(EL('✅ رجعت صلاحياته لصلاحيات وظيفته','✅ The permissions are back to those of the job')); }
    render();
  };
  window.liveSetRole = async function(uidv, role){
    const p=LIVE.profiles.find(x=>x.user_id===uidv); if(!p || !role){ render(); return; }
    const self = uidv===LIVE.user.id;
    if(self && role==='client'){ render(); return; }
    if(!confirm(self?`${EL('تغيير مسماك الوظيفي إلى «','Change your job title to “')}${roleLabel(role)}${EL('»؟','”?')}\n${EL('تبقى أدمن النظام بكل الصلاحيات.','You stay the system admin with every permission.')}`:`${EL('تغيير وظيفة ','Change the job of ')}${p.display_name||p.email}${EL(' إلى «',' to “')}${roleLabel(role)}${EL('»؟','”?')}\n${EL('صلاحياته ترجع لصلاحيات الوظيفة الجديدة.','The permissions go back to those of the new job.')}`)){ render(); return; }
    const patch=self? {role} : {role, perms:{}};
    if(role==='client') patch.member_id=null;
    else { patch.client_id=null; if(!p.member_id){ const m=STATE.team.find(x=>(x.email||'').toLowerCase()===(p.email||'').toLowerCase()); if(m) patch.member_id=m.id; } }
    const err=await updateProfile(uidv, patch);
    if(err){ alert(EL('تعذّر التغيير: ','Could not change it: ')+err); render(); return; }
    logAudit(null,'تغيير وظيفة مستخدم', `${p.display_name||p.email}: ${roleLabel(role)}`);
    if(self){ location.reload(); return; }
    render();
  };
  window.liveSetLink = async function(uidv, field, val){
    const p=LIVE.profiles.find(x=>x.user_id===uidv); if(!p || !['member_id','client_id'].includes(field)) return;
    const err=await updateProfile(uidv, {[field]: val||null});
    if(err){ alert(EL('تعذّر الربط: ','Could not link it: ')+err); render(); return; }
    logAudit(null,'ربط حساب مستخدم', `${p.display_name||p.email}`);
    if(uidv===LIVE.user.id){ location.reload(); return; }
    render();
  };
  window.liveStartReset = function(uidv){ LIVE.resetFor=uidv; LIVE.resetPass=genTempPass(); render(); };
  window.liveCancelReset = function(){ LIVE.resetFor=null; LIVE.resetPass=''; render(); };
  window.liveConfirmReset = async function(uidv){
    const p=LIVE.profiles.find(x=>x.user_id===uidv); if(!p || LIVE.busy) return;
    const pass=((document.getElementById('lu-rp-'+uidv)||{}).value||'').trim();
    if(pass.length<8){ alert(EL('كلمة المرور المؤقتة 8 أحرف على الأقل.','The temporary password has at least 8 characters.')); return; }
    LIVE.busy=true; render();
    const r=await callAdmin('resetPassword', {user_id:uidv, password:pass});
    LIVE.busy=false;
    if(!r.ok){ alert(EL('⚠️ لم تتغير كلمة المرور: ','⚠️ The password did not change: ')+fnErr(r)); render(); return; }
    p.password_set=false; LIVE.resetFor=null; LIVE.resetPass='';
    logAudit(null,'كلمة مرور مؤقتة جديدة', p.display_name||p.email);
    const mem=STATE.team.find(m=>m.id===p.member_id)||{};
    LIVE.cred={name:p.display_name||p.email, email:p.email, pass, phone:mem.phone||'', title:'تم تعيين كلمة مرور مؤقتة جديدة'};
    render(); try{ window.scrollTo({top:0}); }catch(e){}
  };
  window.liveToggleActive = async function(uidv, val){
    const p=LIVE.profiles.find(x=>x.user_id===uidv); if(!p || LIVE.busy) return;
    if(!confirm(val?`${EL('إعادة تفعيل دخول ','Turn on the sign-in of ')}${p.display_name||p.email}${EL('؟','?')}`:`${EL('إيقاف دخول ','Stop the sign-in of ')}${p.display_name||p.email}${EL('؟','?')}\n${EL('يتوقف وصوله لأي بيانات فوراً، ويبقى سجله وتاريخه محفوظين. يمكنك إعادة تفعيله بضغطة.','All access to data stops at once, and the history is kept. You can turn it on again with one press.')}`)) return;
    LIVE.busy=true; render();
    const r=await callAdmin('setActive', {user_id:uidv, active:!!val});
    LIVE.busy=false;
    if(!r.ok){
      const err=await updateProfile(uidv, {active:!!val});      /* the database still blocks all data access without the service */
      if(err){ alert(EL('تعذّر التنفيذ: ','Could not do it: ')+fnErr(r)); render(); return; }
      toast((val?EL('✅ أُعيد التفعيل','✅ Turned on again'):EL('⛔ أُوقف وصوله للبيانات','⛔ Access to data was stopped'))+' — '+fnErr(r), true);
    } else toast(val?EL('✅ أُعيد تفعيل الدخول','✅ Sign-in is on again'):EL('⛔ أُوقف الدخول — سجله محفوظ','⛔ Sign-in is stopped — the history is kept'));
    p.active=!!val; logAudit(null, val?'إعادة تفعيل مستخدم':'إيقاف دخول مستخدم', p.display_name||p.email);
    render();
  };
  window.liveCancelInvite = async function(email){ if(!confirm(EL('إلغاء دعوة ','Cancel the invitation of ')+email+EL('؟','?'))) return; await sb.from('invites').delete().eq('email',email); await loadUsers(); };
  window.liveExport = function(){
    const out={exportedAt:new Date().toISOString(), by:LIVE.user&&LIVE.user.email, data:{}};
    Object.entries(STATE_KEY).forEach(([c,k])=>{ out.data[c]=STATE[k]; });
    const blob=new Blob([JSON.stringify(out,null,1)],{type:'application/json'}); const a=document.createElement('a');
    a.href=URL.createObjectURL(blob); a.download='gorillas-agencyos-backup-'+today()+'.json'; a.click();
  };

  /* ---------- instant updates: new leads and notifications arrive without a refresh ---------- */
  const RT_COLS = {leads:'leads', notifications:'notifications'};
  /* An event can be late, or come after a newer one, and one that says "deleted" carries only the key. So the screen never goes back to an older row, and a deleted row does not come back by an event alone.
     Whenever the order cannot be known, rtApply changes nothing and answers 'ask': the row is read again from the database (rtAsk). Known by `version` where the table has one, otherwise by the time the database wrote the row. */
  let rtCount = 0, filled = true; const rtAt = new Map(), rtGone = new Set();                              // the number of the last event of a row; the rows an event said were deleted
  const rtWhen = r=>{ const t=String((r||{}).updated_at||''), m=t.match(/\.(\d+)/); return t ? Math.floor(Date.parse(t)/1000)*1e6 + Number(((m?m[1]:'')+'000000').slice(0,6)) : 0; };
  const rtOlder = (a, b)=> !a || !b ? false : a.version && b.version ? a.version<b.version : rtWhen(a)>0 && rtWhen(a)<rtWhen(b);
  function rtApply(ev, row, oldRow){
    const c = (row && row.collection) || (oldRow && oldRow.collection); const k = RT_COLS[c]; if(!k || !Array.isArray(STATE[k])) return false;
    const snap = LIVE.snap[c] || (LIVE.snap[c] = new Map());
    const cache = LIVE.cache[c] || (LIVE.cache[c] = []);
    if(ev==='DELETE'){
      const id = String((oldRow||{}).id||''); if(!id) return false;
      rtAt.set(c+'|'+id, ++rtCount); rtGone.add(c+'|'+id);
      const i = STATE[k].findIndex(x=>String(x.id)===id); if(i<0) return false;
      if(snap.has(id) && snap.get(id)!==JSON.stringify(STATE[k][i])) return false;           // unsaved local edit wins
      STATE[k].splice(i,1); snap.delete(id); LIVE.cache[c] = cache.filter(r=>r.id!==id); return true;
    }
    const id = String(row.id), data = row.data; if(!data) return false;
    rtAt.set(c+'|'+id, ++rtCount); if(rtGone.has(c+'|'+id)) return 'ask';
    const ci = cache.findIndex(r=>r.id===id), i = STATE[k].findIndex(x=>String(x.id)===id);
    const mine = i>=0 && snap.has(id) && snap.get(id)!==JSON.stringify(STATE[k][i]);
    if(ci>=0 && i>=0 && !mine && snap.get(id)!==JSON.stringify(data) && (rtOlder(row, cache[ci]) || (rtWhen(row)===rtWhen(cache[ci]) && row.version===cache[ci].version) || snap.get(id)!==JSON.stringify(cache[ci].data))) return 'ask';   // older, of the same moment, or something of his was stored since
    if(ci<0) cache.push(row); else if(!rtOlder(row, cache[ci])) cache[ci]=row;
    if(i<0){ (c==='notifications'? STATE[k].unshift(data) : STATE[k].unshift(data)); snap.set(id, JSON.stringify(data)); return ev==='INSERT' ? 'new' : true; }
    const local = JSON.stringify(STATE[k][i]);
    if(local===JSON.stringify(data)){ snap.set(id, local); return false; }
    if(mine) return false;                                                                   // unsaved local edit wins; its save follows
    STATE[k][i] = data; snap.set(id, JSON.stringify(data)); return true;
  }
  /* what the database says about one row now. row = null: it is not there, or not his to read any more. Something he has not stored yet stays as he left it */
  function rtTruth(c, id, row){
    const k=RT_COLS[c], snap=LIVE.snap[c]||(LIVE.snap[c]=new Map()), cache=LIVE.cache[c]||(LIVE.cache[c]=[]), i=STATE[k].findIndex(x=>String(x.id)===id), ci=cache.findIndex(r=>r.id===id), is=row?JSON.stringify(row.data):'';
    if(i>=0 ? snap.get(id)!==JSON.stringify(STATE[k][i]) : snap.has(id)) return false;
    if(!row){ if(ci>=0) cache.splice(ci,1); snap.delete(id); if(i<0) return false; STATE[k].splice(i,1); return true; }
    rtGone.delete(c+'|'+id); if(ci<0) cache.push(row); else cache[ci]=row;
    if(i>=0 && snap.get(id)===is) return false;
    if(i<0) STATE[k].unshift(row.data); else STATE[k][i]=row.data; snap.set(id, is); return true;
  }
  /* a colleague's requests under a cover (GA-036): the three functions of the database, as they answer. A database without them says so, and the page then shows nothing of it */
  LIVE.cover = async (name, args)=>{ let r; try{ r=await sb.rpc('lead_cover'+name, args); }catch(e){ r={error:{}}; } if(!r.error) return {data:r.data}; const c=r.error.code||''; return /^(PGRST202|42883)$/.test(c) ? {error:'none'} : /^[0-9A-Z]{5}$/.test(c) ? {error:c, say:r.error.message} : {error:'offline'}; };
  LIVE.heard = ()=> rtCount;
  /* an event of the same row came while his save of it was on its way: which of the two is stored is asked */
  LIVE.wrote = (c, id, data, at)=>{ const held = RT_COLS[c] && (rtAt.get(c+'|'+id)||0)>at && (LIVE.cache[c]||[]).find(r=>r.id===id); if(held && plain(held.data)!==plain(JSON.parse(JSON.stringify(data)))) rtAsk(c, id); };
  const rtDoubt = new Map(); let rtSoon = null, rtBad = 0;                                    // collection → the rows to read again; null = all of them, after the line was cut
  function rtAsk(c, id){ if(id===undefined) rtDoubt.set(c, null); else if(rtDoubt.get(c)!==null) rtDoubt.set(c, (rtDoubt.get(c)||new Set()).add(id)); clearTimeout(rtSoon); rtSoon=setTimeout(rtRead, 30); }
  async function rtRead(){
    const work=[...rtDoubt]; rtDoubt.clear();
    for(const [c, set] of work){
      const ids=set && [...set], at=rtCount, snap=LIVE.snap[c]||new Map(), was=new Map(snap), got=new Map(); let changed=false;
      try{
        for(let from=0, n=ids?100:1000, all=1; ids ? from<ids.length : all; from+=n){
          let q=sb.from('records').select('collection,id,data,seq,updated_at').eq('collection',c); q = ids ? q.in('id', ids.slice(from, from+n)) : q.order('seq',{ascending:true}).range(from, from+n-1);
          const {data, error}=await q; if(error) throw error; data.forEach(r=>got.set(String(r.id), r)); all = data.length===n;
        }
      }catch(e){ console.warn('realtime read', e.message||e); if(rtBad++<5) (ids||[undefined]).forEach(id=>setTimeout(()=>rtAsk(c, id), 3000*rtBad)); continue; }
      rtBad=0; if(!Array.isArray(STATE[RT_COLS[c]])) continue;
      (ids || new Set([...was.keys(), ...got.keys()])).forEach(id=>{
        if((rtAt.get(c+'|'+id)||0)>at || (LIVE.snap[c]||snap).get(id)!==was.get(id)) return rtAsk(c, id);    // it changed while it was being read
        changed = rtTruth(c, id, got.get(id)||null) || changed;
      });
      if(changed) rtRender();
    }
  }
  /* a full reading can be older than an event that came while it was on its way */
  function rtKeep(cache, since){
    rtAt.forEach((n, key)=>{ if(n<=since) return; const c=key.slice(0, key.indexOf('|')), id=key.slice(c.length+1), held=(LIVE.cache[c]||[]).find(r=>r.id===id), list=cache[c]||(cache[c]=[]), i=list.findIndex(r=>r.id===id);
      if(rtGone.has(key)){ if(i>=0) list.splice(i,1); } else if(held && i<0) list.push(held); else if(held && rtOlder(list[i], held)) list[i]=held; rtAsk(c, id); });
  }
  let rtTimer = null;
  /* The page fills in what an older request lacks as it opens (loadAll). That is not something he wrote. Counted as unsaved, no event of that request would be taken, and his first save would write it back as it was when he opened the page, over what a colleague stored since.
     runEscalationChecks is the first job after the filling. Where a request came without an owner, the page fills in the first seller. Nobody chose him, the database does not know of him, and the next reading takes him off again. So it stays without an owner here too, and the management gives it out. */
  const checks = window.runEscalationChecks;
  if(typeof checks==='function') window.runEscalationChecks = function(){
    if(!filled){ filled=true; const s=LIVE.snap.leads, rows=new Map((LIVE.cache.leads||[]).map(r=>[r.id, r])); if(s) STATE.leads.forEach(l=>{ const id=String(l.id), r=rows.get(id); if(r && s.has(id)){ if(!('ownerId' in r.data)) l.ownerId=null; const t=JSON.stringify(l); s.set(id, t); r.data=JSON.parse(t); } }); }
    return checks.apply(this, arguments);
  };
  function rtRender(){
    clearTimeout(rtTimer);
    rtTimer = setTimeout(()=>{
      const a = document.activeElement;
      if(a && /INPUT|TEXTAREA|SELECT/.test(a.tagName)){ LIVE.rtDirty = true; return; }      // don't disturb typing — render on blur
      LIVE.rtDirty = false; render();
    }, 250);
  }
  document.addEventListener('focusout', ()=>{ if(LIVE.rtDirty) setTimeout(()=>{ const a=document.activeElement; if(!(a && /INPUT|TEXTAREA|SELECT/.test(a.tagName)) && LIVE.rtDirty){ LIVE.rtDirty=false; render(); } }, 300); }, true);
  function startRealtime(){
    if(LIVE.rt || !LIVE.profile || LIVE.profile.role==='client') return;
    try{
      LIVE.rt = sb.channel('records-live')
        .on('postgres_changes', {event:'*', schema:'public', table:'records', filter:'collection=in.(leads,notifications)'}, (p)=>{
          try{
            const x = p.new && p.new.collection ? p.new : p.old || {}, r = rtApply(p.eventType, p.new && p.new.collection ? p.new : null, p.old);
            if((r==='ask' || (r && p.eventType==='DELETE')) && RT_COLS[x.collection] && x.id) rtAsk(x.collection, String(x.id));
            if(!r || r==='ask') return;
            if(r==='new' && p.new.collection==='leads'){
              const l = p.new.data || {};
              if(l.ownerId===STATE.currentMemberId || (typeof canAssignLeads==='function' && canAssignLeads()))
                toast(EL('📥 عميل محتمل جديد: ','📥 New lead: ')+(l.name||'')+(l.company?' — '+l.company:'')+(l.ownerId===STATE.currentMemberId?EL(' — لك، تواصل الآن',' — for you, make contact now'):''));
            }
            rtRender();
          }catch(e){ console.warn('realtime apply', e); }
        })
        .subscribe((st)=>{ const cut = LIVE.rtStatus && LIVE.rtStatus!==st; LIVE.rtStatus = st; if(st==='SUBSCRIBED' && cut) Object.keys(RT_COLS).forEach(c=>rtAsk(c)); });       // what happened while the line was down was never sent
    }catch(e){ console.warn('realtime', e); }
  }
  LIVE.startRealtime = startRealtime;

  /* ---------- admin: Meta Lead Ads (Make) + Google Sheets connection ---------- */
  const FN_URL = CFG.url.replace(/\/+$/,'') + '/functions/v1/lead-intake';
  const LI = LIVE.leadInt = {status:null, loading:false, err:'', key:'', token:'', sheetUrl:'', test:null, busy:false};
  const rand = (n)=>{ const a=new Uint8Array(n); crypto.getRandomValues(a); return btoa(String.fromCharCode(...a)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,''); };
  async function sha256hex(t){ const b=await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)); return [...new Uint8Array(b)].map(x=>x.toString(16).padStart(2,'0')).join(''); }
  async function loadIntStatus(){
    if(LI.loading) return; LI.loading=true;
    try{ const {data, error} = await sb.rpc('admin_secret_status'); if(error) throw error; LI.status = data||{}; LI.err=''; }
    catch(e){ LI.err = /function .* does not exist|Could not find/i.test(e.message||'') ? 'الربط لم يُفعّل في قاعدة البيانات بعد.' : (e.message||String(e)); LI.status = LI.status||{}; }
    LI.loading=false; render();
  }
  async function setSecret(k, v){ const {error} = await sb.rpc('admin_set_secret', {k, v}); if(error) throw error; }
  const esc2 = (t)=> (typeof esc==='function'? esc(t) : String(t));
  const fmtAt = (iso)=>{ try{ return new Date(iso).toLocaleString(EL('ar-KW-u-nu-latn','en-GB'),{dateStyle:'medium', timeStyle:'short', timeZone:'Asia/Kuwait'}); }catch(e){ return iso; } };
  function sheetScript(token){
    /* lines 1–2 stay the same in every version, so the code can be updated without retyping the secret on line 2 */
    return `/* Gorillas AgencyOS → Google Sheet (Leads). Paste into Extensions → Apps Script, then Deploy → New deployment → Web app. */
const TOKEN = '${token||'ضع_رمز_الشيت_هنا'}';
/* v2 — the sheet is a permanent record: every column is written by its header name, rows are NEVER deleted
   (an archived / deleted lead only gets a date in «مؤرشف / محذوف من النظام»), and columns you add yourself are never touched. */
const SHEET = 'Leads';
const COLUMNS = ['Lead ID','وصل','الاسم','الشركة','الانستقرام','الرقم','الإيميل','مجال النشاط','الخدمة المطلوبة','متى يبي يبدأ','المصدر','الحملة / الإعلان','الأولوية','المسؤول','حالة العميل','مفتوح / مغلق','المرحلة','أول تواصل','آخر تواصل','موعد المتابعة','الخطوة الجاية','ملاحظات','سبب الإغلاق','القيمة (د.ك)','تاريخ الإغلاق','مؤرشف / محذوف من النظام','آخر تحديث'];
const ID = 'Lead ID', GONE = 'مؤرشف / محذوف من النظام', UPDATED = 'آخر تحديث', STATUS = 'حالة العميل', VALUE = 'القيمة (د.ك)';
const COLORS = {'جديد':'#e8f0fe','لا يرد':'#fde7e9','خلال المتابعة':'#fff4e5','عرض مفتوح':'#e6f4ea','مؤجل':'#f1f3f4','تم التوقيع':'#ceead6','غير مهتم':'#fad2cf','غير مؤهل':'#e8eaed','مهمل':'#e8eaed'};
const OLD = {arrived:'وصل',name:'الاسم',company:'الشركة',instagram:'الانستقرام',phone:'الرقم',email:'الإيميل',industry:'مجال النشاط',service:'الخدمة المطلوبة',start:'متى يبي يبدأ',source:'المصدر',campaign:'الحملة / الإعلان',priority:'الأولوية',owner:'المسؤول',stage:'المرحلة',first_contact:'أول تواصل',last_contact:'آخر تواصل',next_follow_up:'موعد المتابعة',next_step:'الخطوة الجاية',notes:'ملاحظات',loss:'سبب الإغلاق',value:VALUE,updated:UPDATED};

function doPost(e) {
  var b;
  try { b = JSON.parse(e.postData.contents); } catch (x) { return out_({ok:false, error:'bad json'}); }
  if (!b || b.token !== TOKEN) return out_({ok:false, error:'unauthorized'});
  var id = String(b.lead_id || ''); if (!id) return out_({ok:false, error:'no id'});
  var lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    var sh = sheet_(), cells = [[ID, id]];
    if (b.deleted) cells.push([GONE, 'محذوف من النظام ' + (b.at || '')], [UPDATED, String(b.at || '')]);
    else if (Array.isArray(b.cells)) cells = cells.concat(b.cells);
    else Object.keys(OLD).forEach(function (k) { if (b[k] != null) cells.push([OLD[k], b[k]]); });   // the first version's format
    var cols = columns_(sh, cells.map(function (c) { return String(c[0]); }));
    var row = findRow_(sh, cols[ID], id);
    if (!row) { if (b.deleted) return out_({ok:true, row:0}); row = sh.getLastRow() + 1; }
    write_(sh, row, cols, cells);
    return out_({ok:true, row:row});
  } finally { lock.releaseLock(); }
}
function findRow_(sh, col, id) {
  var last = sh.getLastRow(); if (last < 2) return 0;
  var f = sh.getRange(2, col, last - 1, 1).createTextFinder(id).matchEntireCell(true).findNext();
  return f ? f.getRow() : 0;
}
function columns_(sh, names) {          // header → column number; a missing header is added at the end
  var n = Math.max(sh.getLastColumn(), 1), head = sh.getRange(1, 1, 1, n).getValues()[0], cols = {};
  head.forEach(function (h, i) { if (h !== '' && !cols[h]) cols[String(h)] = i + 1; });
  var end = head.filter(function (h) { return h !== ''; }).length ? head.length : 0;
  names.forEach(function (h) { if (!cols[h]) { end++; sh.getRange(1, end).setValue(h); style_(sh.getRange(1, end)); cols[h] = end; } });
  return cols;
}
function write_(sh, row, cols, cells) {
  var m = {};
  cells.forEach(function (c) { var col = cols[String(c[0])]; if (col) m[col] = c[1] == null ? '' : String(c[1]); });
  var ks = Object.keys(m).map(Number).sort(function (a, b) { return a - b; }), i = 0;
  while (i < ks.length) {                // one write per run of side-by-side columns
    var j = i; while (j + 1 < ks.length && ks[j + 1] === ks[j] + 1) j++;
    var vals = []; for (var k = i; k <= j; k++) vals.push(m[ks[k]]);
    sh.getRange(row, ks[i], 1, vals.length).setNumberFormat('@').setValues([vals]);
    i = j + 1;
  }
  var v = m[cols[VALUE]];
  if (cols[VALUE] && v !== undefined && v !== '' && !isNaN(Number(v))) sh.getRange(row, cols[VALUE]).setNumberFormat('#,##0.###').setValue(Number(v));
  var s = m[cols[STATUS]];
  if (cols[STATUS] && s !== undefined) sh.getRange(row, cols[STATUS]).setBackground(COLORS[s] || null);
}
function style_(r) { r.setFontWeight('bold').setBackground('#1d2a3e').setFontColor('#ffffff'); }
function sheet_() {
  var ss = SpreadsheetApp.getActive(), sh = ss.getSheetByName(SHEET);
  if (!sh) sh = ss.insertSheet(SHEET);
  if (sh.getLastRow() === 0) { sh.getRange(1, 1, 1, COLUMNS.length).setValues([COLUMNS]); style_(sh.getRange(1, 1, 1, COLUMNS.length)); sh.setFrozenRows(1); sh.setRightToLeft(true); }
  return sh;
}
// run once after pasting: lays the columns out in order (only while the sheet has no rows yet; otherwise it only adds what is missing)
function setup() {
  var sh = sheet_();
  if (sh.getLastRow() <= 1) {
    sh.getRange(1, 1, 1, Math.max(sh.getLastColumn(), 1)).clearContent().clearFormat();
    sh.getRange(1, 1, 1, COLUMNS.length).setValues([COLUMNS]); style_(sh.getRange(1, 1, 1, COLUMNS.length));
  } else columns_(sh, COLUMNS);
  sh.setFrozenRows(1); sh.setRightToLeft(true);
}
function out_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
`;
  }
  const MAKE_FIELDS = [['lead_id','ID (رقم الـ Lead)'],['full_name','Full name — الاسم'],['phone','Phone number — الرقم'],['email','Email (إذا موجود)'],['company','جواب «اسم الشركة»'],['instagram','جواب «حساب الانستقرام»'],['industry','جواب «مجال النشاط»'],['service','جواب «الخدمة المطلوبة»'],['start','جواب «متى تبي تبدأ»'],['campaign_name','Campaign name'],['ad_name','Ad name'],['form_name','Form name']];
  window.renderLeadIntegration = function(){
    if(!isAdmin()) return '';
    if(LI.status===null && !LI.loading) setTimeout(loadIntStatus, 0);
    const st = LI.status||{}, has = k=>!!st[k];
    const row = (ok, t)=>`<div style="display:flex;gap:8px;align-items:center;padding:4px 0;"><span class="badge ${ok?'client-visible':'risk'}">${ok?EL('✔ جاهز','✔ Ready'):EL('✖ ناقص','✖ missing')}</span><span>${t}</span></div>`;
    const copyBtn = (id)=>`<button class="btn btn-sm btn-ghost" onclick="liveCopy('${id}')">${EL('📋 نسخ','📋 Copy')}</button>`;
    return `<div class="card"><h3>${EL('🔌 الربط: إعلانات ميتا ← النظام ← Google Sheets','🔌 Connection: Meta ads → the system → Google Sheets')}</h3>
      ${LI.err?`<div class="critical-box"><div class="critical-head">⚠️ ${esc2(LI.err)}</div></div>`:''}
      ${LI.loading&&!LI.status?('<p class="hint">'+EL('جاري التحقق…','Checking…')+'</p>'):`
      ${row(has('lead_intake_key_hash'), 'مفتاح Make'+(has('lead_intake_key_hash')?' — آخر إنشاء '+fmtAt(st.lead_intake_key_hash.at):''))}
      ${row(has('sheet_token') && has('sheet_webhook_url'), 'Google Sheet'+(has('sheet_webhook_url')?' — '+esc2(st.sheet_webhook_url.hint||'')+' · '+fmtAt(st.sheet_webhook_url.at):''))}`}
      <p class="hint">${EL('كل عميل محتمل يملأ نموذج الإعلان يصل هنا خلال ثوانٍ، ويُسند إلى موظف المبيعات الأعلى KPI، ويُحفظ له صف في الشيت يتحدث كلما تغيّرت حالته.','Every lead who fills in the ad form arrives here within seconds, is assigned to the salesperson with the highest KPI, and gets a row in the sheet that updates whenever his status changes.')}</p></div>

    <div class="card"><h3>${EL('1️⃣ Make — من فورم ميتا للنظام','1️⃣ Make — from the Meta form to the system')}</h3>
      <ol class="hint" style="margin:0 0 10px; padding-inline-start:18px;">
        <li>${EL('في Make: سيناريو جديد ← ','In Make: a new scenario → ')}<b>Facebook Lead Ads ${EL('←','→')} Watch Leads</b>${EL(' ← اختر صفحة Gorillas والفورم.',' → Choose the Gorillas page and the form.')}</li>
        <li>${EL('أضف بعده ','After it add ')}<b>HTTP ${EL('←','→')} Make a request</b>${EL(': الطريقة ',': How ')}<b>POST</b>${EL('، والرابط:',', with the link:')}</li></ol>
      <div class="lead-copy"><code id="li-url">${esc2(FN_URL)}</code>${copyBtn('li-url')}</div>
      <ol class="hint" start="3" style="margin:10px 0; padding-inline-start:18px;">
        <li>${EL('Headers: أضف ','Headers: add ')}<b>x-intake-key</b>${EL(' وقيمته المفتاح الذي تنشئه في الأسفل (تلصقه أنت في Make).',' and its value is the key you create below (you paste it in Make yourself).')}</li>
        <li>Body type: <b>Application/x-www-form-urlencoded</b>${EL(' ← أضف هذه الحقول (Key كما هو بالضبط، والقيمة اخترها من مخرجات Watch Leads):',' → Add these fields (the key exactly as it is, and take the value from the output of Watch Leads):')}</li></ol>
      ${bizTable(['Key',EL('القيمة من Watch Leads','Value from Watch Leads')], MAKE_FIELDS.map(([k,v])=>`<tr><td dir="ltr" style="font-family:ui-monospace,monospace;"><b>${k}</b></td><td>${v}</td></tr>`))}
      <p class="hint">${EL('أي سؤال إضافي في النموذج: أضفه بأي اسم، ويظهر في بطاقة العميل المحتمل تحت «تفاصيل الفورم». الـ Lead نفسه لا يتكرر وإن أُرسل مرتين.','Any other question in the form: add it under any name, and it shows on the lead\'s card under “Form details”. The same lead is not repeated even if it is sent twice.')}</p>
      ${LI.key?`<div class="gate-box"><b>${EL('🔑 مفتاحك الجديد — يظهر مرة واحدة فقط:','🔑 Your new key — shown only once:')}</b><div class="lead-copy" style="margin-top:6px;"><code id="li-key">${esc2(LI.key)}</code>${copyBtn('li-key')}</div><p class="hint" style="margin:6px 0 0;">${EL('انسخه الآن والصقه في Make. النظام يحفظ بصمته فقط، فلا يمكن عرضه مرة أخرى. ','Copy it now and paste it in Make. The system keeps only its fingerprint, so it cannot be shown again. ')}<button class="btn btn-sm btn-ghost" onclick="liveHideKey()">${EL('إخفاء','Hide')}</button></p></div>`
        :`<button class="btn btn-sm" ${LI.busy?'disabled':''} onclick="liveNewIntakeKey()">🔑 ${has('lead_intake_key_hash')?EL('إنشاء مفتاح جديد (يوقف القديم)','Create a new key (stops the old one)'):EL('إنشاء مفتاح Make','Create a Make key')}</button>`}
      <p class="hint">${EL('5. شغّل السيناريو (ON) وجرّبه بـ «Run once» مع Lead تجريبي من ','5. Turn the scenario ON and test it with “Run once” and a test lead from ')}<b>Meta Lead Ads Testing Tool</b>${EL('. في الخطة المجانية يفحص Make النموذج كل 15 دقيقة على الأقل إن لم يكن الـ Trigger فورياً.','. On the free plan Make checks the form every 15 minutes at least, unless the trigger is instant.')}</p></div>

    <div class="card"><h3>${EL('2️⃣ Google Sheets — مرجع دائم وحالة محدّثة','2️⃣ Google Sheets — a permanent record with the latest status')}</h3>
      <p class="hint">${EL('الشيت سجل دائم: كل عميل محتمل له صف بحالته (من الـ9 حالات المعتمدة) ويتحدث تلقائياً. ','The sheet is a permanent record: every lead has a row with its status (one of the 9 approved ones), updated automatically. ')}<b>${EL('لا يُحذف أي صف أبداً','No row is ever deleted')}</b>${EL(' — العميل الذي يُؤرشف أو يُحذف من النظام يبقى صفه ويُكتب تاريخه في عمود «مؤرشف / محذوف من النظام». الأعمدة التي تضيفها بنفسك في الشيت لا يلمسها النظام، لكن أي تعديل يدوي على أعمدة النظام يُكتب فوقه مع أول تحديث.',' — A lead who is archived or deleted in the system keeps his row, and the date is written in the column for archived or deleted leads. The system does not touch columns you add yourself, but anything typed in the system\'s columns is written over at the next update.')}</p>
      <ol class="hint" style="margin:0 0 10px; padding-inline-start:18px;">
        <li>${EL('افتح شيت جديد ← ','Open a new sheet → ')}<b>Extensions ${EL('←','→')} Apps Script</b>${EL(' ← امسح الموجود والصق الكود تحت.',' → Clear what is there and paste the code below.')}</li>
        <li>${EL('شغّل الدالة ','Run the function ')}<b>setup</b>${EL(' مرة (يطلب صلاحية الشيت — وافق).',' once (it asks for access to the sheet — agree).')}</li>
        <li><b>Deploy ${EL('←','→')} New deployment ${EL('←','→')} Web app</b>: Execute as <b>Me</b> · Who has access <b>Anyone</b>${EL(' ← Deploy ← انسخ رابط ',' → Deploy → copy the link ')}<b>Web app URL</b>${EL(' (ينتهي بـ /exec).',' (ends with /exec).')}</li>
        <li>${EL('الصق الرابط تحت واحفظ.','Paste the link below and save.')}</li></ol>
      ${LI.token?`<div class="gate-box" style="margin-bottom:10px;"><b>${EL('📄 كود الشيت — فيه رمز سري يظهر مرة واحدة:','📄 The sheet code — it has a secret that is shown only once:')}</b><div class="lead-copy" style="align-items:flex-start; margin-top:6px;"><pre class="lead-code" id="li-code" style="flex:1;">${esc2(sheetScript(LI.token))}</pre>${copyBtn('li-code')}</div></div>`
        :`<button class="btn btn-sm" ${LI.busy?'disabled':''} onclick="liveNewSheetToken()">📄 ${has('sheet_token')?EL('إنشاء كود جديد (يوقف القديم)','Create a new code (stops the old one)'):EL('إنشاء كود الشيت','Create the sheet code')}</button>`}
      <div class="form-grid" style="margin-top:10px;"><div class="field" style="grid-column:1/-1;"><label>${EL('رابط Web app','Web app link')}</label><input id="li-sheet" dir="ltr" placeholder="https://script.google.com/macros/s/…/exec" value="${esc2(LI.sheetUrl)}" oninput="AGENCY_LIVE.leadInt.sheetUrl=this.value"/></div></div>
      <div class="acct-actions"><button class="btn btn-sm" ${LI.busy?'disabled':''} onclick="liveSaveSheetUrl()">${EL('💾 حفظ الرابط','💾 Save the link')}</button>${has('sheet_webhook_url')?`<button class="btn btn-sm btn-danger-ghost" onclick="liveStopSheet()">${EL('إيقاف المزامنة','Stop the sync')}</button>`:''}</div>
      <p class="hint">${EL('الشيت يتحدث تلقائياً كلما تغيّرت مرحلة العميل المحتمل أو مسؤوله أو موعد متابعته أو ملاحظاته. التعديل يكون من النظام، والشيت للأرشيف والمشاركة.','The sheet updates automatically whenever a lead\'s stage, person in charge, follow-up date or notes change. Changes are made in the system, and the sheet is for the archive and for sharing.')}</p></div>

    <div class="card"><h3>${EL('3️⃣ تجربة الربط','3️⃣ Test the connection')}</h3>
      <p class="hint" style="margin-top:0;">${EL('يرسل عميلاً محتملاً تجريبياً عبر الطريق نفسه الذي يمر به عميل ميتا الحقيقي (التوزيع، وقت الرد، الإشعار، والشيت).','Sends a test lead along the same path as a real Meta lead (distribution, reply time, notification and the sheet).')}</p>
      <button class="btn btn-sm" ${LI.busy?'disabled':''} onclick="liveTestLead()">${EL('📤 إرسال عميل محتمل تجريبي','📤 Send a test lead')}</button>
      ${LI.test?`<div class="${LI.test.ok?'gate-box':'critical-box'}" style="margin-top:10px;">${LI.test.ok?`${EL('✅ وصل — المسؤول: ','✅ Arrived — in charge: ')}<b>${esc2(LI.test.owner||'بدون (توزيع يدوي)')}</b>${EL(' · الأولوية ',' · Priority ')}${esc2(LI.test.priority||'')}${LI.test.respond_before_iso?EL(' · يجب أن يتواصل قبل ',' · contact is due before ')+esc2(kwClock(LI.test.respond_before_iso))+' '+esc2(kwDay(LI.test.respond_before_iso)):''}${LI.test.duplicate_of?EL(' · ⚠️ موجود مسبقاً: ',' · ⚠️ already there: ')+esc2(LI.test.duplicate_of):''}`:'⚠️ '+esc2(LI.test.error||'فشل')}</div>`:''}
    </div>`;
  };
  window.liveCopy = async function(id){
    const el=document.getElementById(id); if(!el) return; const t=el.innerText;
    try{ await navigator.clipboard.writeText(t); toast(EL('📋 تم النسخ','📋 Copied')); }
    catch(e){ const r=document.createRange(); r.selectNodeContents(el); const s=getSelection(); s.removeAllRanges(); s.addRange(r); toast(EL('حدّدنا النص — انسخه (Ctrl/⌘+C)','The text is selected — copy it (Ctrl/⌘+C)')); }
  };
  window.liveHideKey = function(){ LI.key=''; render(); };
  window.liveNewIntakeKey = async function(){
    if(!isAdmin()) return;
    if(LI.status && LI.status.lead_intake_key_hash && !confirm(EL('إنشاء مفتاح جديد يوقف المفتاح الحالي — يجب أن تحدّثه في Make. هل نكمل؟','A new key stops the present one — you have to update it in Make. Go on?'))) return;
    LI.busy=true; render();
    try{ const key='gk_'+rand(30); await setSecret('lead_intake_key_hash', await sha256hex(key)); LI.key=key; logAudit(null,'ربط العملاء المحتملين','إنشاء مفتاح Make جديد'); await loadIntStatus(); }
    catch(e){ toast('⚠️ '+(e.message||e), true); }
    LI.busy=false; render();
  };
  window.liveNewSheetToken = async function(){
    if(!isAdmin()) return;
    if(LI.status && LI.status.sheet_token && !confirm(EL('كود جديد يوقف الشيت الحالي حتى تلصق الكود الجديد في Apps Script وتنشره. هل نكمل؟','A new code stops the present sheet until you paste the new code in Apps Script and publish it. Go on?'))) return;
    LI.busy=true; render();
    try{ const t=rand(30); await setSecret('sheet_token', t); LI.token=t; logAudit(null,'ربط العملاء المحتملين','إنشاء كود Google Sheet'); await loadIntStatus(); }
    catch(e){ toast('⚠️ '+(e.message||e), true); }
    LI.busy=false; render();
  };
  window.liveSaveSheetUrl = async function(){
    if(!isAdmin()) return;
    const u=String((document.getElementById('li-sheet')||{}).value||LI.sheetUrl||'').trim();
    if(!/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(u)){ toast(EL('يجب أن يكون الرابط رابط Web app من Apps Script وأن ينتهي بـ /exec','The link must be a Web app link from Apps Script that ends with /exec'), true); return; }
    LI.busy=true; render();
    try{ await setSecret('sheet_webhook_url', u); LI.sheetUrl=''; logAudit(null,'ربط العملاء المحتملين','حفظ رابط Google Sheet'); toast(EL('✅ حُفظ — أي تغيير على العملاء المحتملين يصل إلى الشيت','✅ Saved — every change on the leads reaches the sheet')); await loadIntStatus(); }
    catch(e){ toast('⚠️ '+(e.message||e), true); }
    LI.busy=false; render();
  };
  window.liveStopSheet = async function(){
    if(!isAdmin() || !confirm(EL('إيقاف مزامنة الشيت؟ (الشيت نفسه يبقى كما هو)','Stop the sync of the sheet? (the sheet itself stays as it is)'))) return;
    try{ await setSecret('sheet_webhook_url', ''); logAudit(null,'ربط العملاء المحتملين','إيقاف مزامنة Google Sheet'); await loadIntStatus(); }catch(e){ toast('⚠️ '+(e.message||e), true); }
  };
  window.liveTestLead = async function(){
    if(!isAdmin()) return;
    LI.busy=true; LI.test=null; render();
    try{
      const n=Math.floor(100+Math.random()*900);
      const {data, error} = await sb.functions.invoke('lead-intake', {body:{lead_id:'test'+Date.now(), campaign_name:'تجربة الربط', ad_name:'تجربة', form_name:'فورم تجريبي', platform:'ig',
        field_data:[{name:'full_name', values:['عميل تجريبي '+n]},{name:'phone_number', values:['+9655'+String(Math.floor(1000000+Math.random()*8999999))]},{name:'اسم الشركة', values:['شركة تجربة '+n]},
          {name:'رابط حساب الانستقرام', values:['@gorillas_test_'+n]},{name:'مجال النشاط', values:['مطاعم']},{name:'الخدمة المطلوبة', values:['إدارة إعلانات']},{name:'متى تبي تبدأ؟', values:['فوراً']}]}});
      if(error){ let msg=error.message||String(error); try{ const j=await error.context.json(); msg=j.error||msg; }catch(e){} throw new Error(msg); }
      LI.test=Object.assign({ok:true}, data||{});
    }catch(e){ LI.test={ok:false, error:e.message||String(e)}; }
    LI.busy=false; render();
  };

  /* ---------- keep everyone's screen fresh (no overwrite while typing) ---------- */
  ['keydown','input','mousedown','touchstart'].forEach(ev=>document.addEventListener(ev, ()=>{ LIVE.lastInput=Date.now(); }, true));
  async function refresh(){
    if(!LIVE.profile || !STATE.loaded || STATE.view==='login') return;
    if(LIVE.pending>0 || Date.now()-LIVE.lastInput<25000) return;
    const busy = ()=>{ const a=document.activeElement; return !!((a && /INPUT|TEXTAREA|SELECT/.test(a.tagName)) || document.querySelector('details[open]')); };
    if(busy()) return;
    const saves=LIVE.saves, input=LIVE.lastInput;
    try{
      const {data:me}=await sb.from('profiles').select('*').eq('user_id', LIVE.user.id).maybeSingle();
      if(!me || !me.active || me.role!==LIVE.profile.role || !!me.is_admin!==!!LIVE.profile.is_admin || me.member_id!==LIVE.profile.member_id){ LIVE.profile=me; if(!me || !me.active){ STATE.view='login'; LIVE.authMode='pending'; render(); return; } location.reload(); return; }
      LIVE.profile=me; STATE.myPerms=(me.perms && typeof me.perms==='object')? me.perms : {};
      await prefetch();
      if(LIVE.pending>0 || LIVE.saves!==saves || LIVE.lastInput!==input || busy()) return;      // he worked while it was being read: it is older than what he has. The next one comes in 90 seconds
      Object.entries(STATE_KEY).forEach(([c,k])=>{
        if(!(c in LIVE.cache) && !LIVE.meta.has(c)) return;
        setSnapFromCache(c); let v=rowsToValue(c); if(v==null) v=SINGLE.has(c)?{}:[];
        v=mergeSplit(c,v);
        if(c==='finSettings') v=Object.assign(JSON.parse(JSON.stringify(FIN_DEFAULTS)), v);
        STATE[k]=v;
      });
      if(STATE.clientSession) STATE.clientSession = STATE.clients.find(x=>x.id===STATE.clientSession.id) || STATE.clientSession;
      render();
    }catch(e){ console.warn('refresh', e); }
  }
  setInterval(refresh, 90000);
  document.addEventListener('visibilitychange', ()=>{ if(document.visibilityState==='visible') refresh(); });
  window.addEventListener('beforeunload', e=>{ if(LIVE.pending>0){ e.preventDefault(); e.returnValue=''; } });

  /* ---------- boot ---------- */
  (async function boot(){
    try{
      sb.auth.onAuthStateChange((ev)=>{ if(ev==='PASSWORD_RECOVERY'){ LIVE.needPassword=true; } });
      const {data:{session}} = await sb.auth.getSession();
      if(!session){ STATE.view='login'; LIVE.authMode='login'; STATE.loaded=true; render(); return; }
      await loadProfile(); await enter();
    }catch(e){
      console.error(e); STATE.view='login'; LIVE.authMode='login'; LIVE.err='تعذّر الاتصال بقاعدة البيانات: '+(e.message||e); STATE.loaded=true; render();
    }
  })();
})();
