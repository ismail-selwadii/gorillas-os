/* =====================================================================
   Gorillas AgencyOS — LIVE layer
   Replaces browser storage with the Supabase database, adds real sign-in,
   invitations and user management. Loaded after the main app script.
   Without a filled config.js the app keeps running in local demo mode.
   ===================================================================== */
(function(){
  const CFG = window.AGENCY_LIVE_CONFIG;
  if(!CFG || !CFG.url || /YOUR_/.test(CFG.url)){ return; }                  // not configured → local demo mode
  if(!window.supabase){ const r=document.getElementById('root'); if(r) r.innerHTML='<div style="padding:40px;text-align:center;font-family:Tajawal,sans-serif;direction:rtl">تعذّر تحميل مكتبة الاتصال بقاعدة البيانات — تحقق من الإنترنت وحدّث الصفحة.</div>'; return; }
  const sb = window.supabase.createClient(CFG.url, CFG.anonKey, {auth:{persistSession:true, autoRefreshToken:true, detectSessionInUrl:true}});
  const LIVE = window.AGENCY_LIVE = {sb, profile:null, profiles:[], invites:[], cache:{}, meta:new Set(), snap:{}, queue:{}, pending:0, lastInput:Date.now(), authMode:'login', needPassword:false, msg:'', err:''};
  const urlHash = location.hash || '';
  if(/type=(invite|recovery|magiclink|signup)/.test(urlHash)) LIVE.needPassword = true;

  /* ---------- collections ---------- */
  const SINGLE = new Set(['chats','notifprefs','bonusRuns','closes','capHistory','finSettings','freelancerPaid']);
  const NEWEST_FIRST = new Set(['audit','notifications','comments','campaignChanges','contentbank']);
  const SPLIT = {
    team:       {to:'salaries',   keys:['monthlySalary','settlement'], canWrite:()=>LIVE.role()==='ceo'},
    finSettings:{to:'finPrivate', keys:['revenueTarget','cashOnHand','collectionRate','budget','expenseApprovalLimit','varianceThreshold','marginFloor','bonusBudget','salesCommissionPct','commissionScope'], canWrite:()=>LIVE.role()==='ceo'},
  };
  const STATE_KEY = {team:'team', clients:'clients', bookings:'bookings', chats:'chats', metrics:'metrics', posts:'posts', files:'files', leads:'leads', complaints:'complaints', notifications:'notifications', comments:'comments', audit:'audit', escalations:'escalations', contentbank:'contentBank', notifprefs:'notifPrefs', compensation:'compensation', kpi:'kpiEvents', templates:'templates', invoices:'invoices', discounts:'discountRequests', campaigns:'campaignReports',
    expenses:'expenses', leaves:'leaves', checkins:'checkins', reviews:'reviews', bonusRuns:'bonusRuns', risks:'risks', accessGrants:'accessGrants', surveys:'surveys', closes:'closes', capHistory:'capHistory', finSettings:'finSettings', freelancerPaid:'freelancerPaid', jobs:'jobs', candidates:'candidates', churnLog:'churnLog', campaignChanges:'campaignChanges', extras:'extras'};
  LIVE.role = ()=> LIVE.profile ? LIVE.profile.role : null;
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
    const all=[]; let from=0; const step=1000;
    while(true){
      const {data, error} = await sb.from('records').select('collection,id,data,seq').order('seq',{ascending:true}).range(from, from+step-1);
      if(error) throw error;
      all.push(...data); if(data.length<step) break; from+=step;
    }
    const cache={}; all.forEach(r=>{ (cache[r.collection]=cache[r.collection]||[]).push(r); });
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
  async function writeRows(c, rows){ /* rows: [{id,data}] ; inserts new, updates existing */
    const snap = LIVE.snap[c] || (LIVE.snap[c]=new Map());
    const changed = rows.filter(r=>snap.get(r.id)!==JSON.stringify(r.data));
    const ins = changed.filter(r=>!snap.has(r.id)), upd = changed.filter(r=>snap.has(r.id));
    let failed=0;
    for(let i=0;i<ins.length;i+=300){
      const chunk=ins.slice(i,i+300).map(r=>({collection:c, id:r.id, data:r.data, client_id:cidOf(c,r.data), member_id:midOf(c,r.data)}));
      const {error}=await sb.from('records').insert(chunk);
      if(error){
        if(/duplicate key/i.test(error.message)){ for(const r of ins.slice(i,i+300)){ const u=await sb.from('records').update({data:r.data, client_id:cidOf(c,r.data), member_id:midOf(c,r.data)}).eq('collection',c).eq('id',r.id); if(u.error) failed++; else snap.set(r.id, JSON.stringify(r.data)); } }
        else { failed+=chunk.length; console.warn('insert', c, error.message); }
      } else chunk.forEach(r=>snap.set(r.id, JSON.stringify(r.data)));
    }
    await Promise.all(upd.map(async r=>{
      const {error, count}=await sb.from('records').update({data:r.data, client_id:cidOf(c,r.data), member_id:midOf(c,r.data)},{count:'exact'}).eq('collection',c).eq('id',r.id);
      if(error || count===0){ failed++; console.warn('update', c, r.id, error?error.message:'no permission'); }
      else snap.set(r.id, JSON.stringify(r.data));
    }));
    return failed;
  }
  async function deleteMissing(c, keepIds){
    const snap = LIVE.snap[c]; if(!snap) return 0;
    const gone=[...snap.keys()].filter(id=>!keepIds.has(id)); if(!gone.length) return 0;
    const {error}=await sb.from('records').delete().eq('collection',c).in('id',gone);
    if(error){ console.warn('delete', c, error.message); return gone.length; }
    gone.forEach(id=>snap.delete(id)); return 0;
  }
  async function syncCollection(c, value){
    const sp=SPLIT[c]; let failed=0;
    if(SINGLE.has(c)){
      const pub = sp? omit(value||{}, sp.keys) : (value||{});
      failed += await writeRows(c, [{id:'__obj__', data:pub}]);
      if(sp && sp.canWrite()) failed += await writeRows(sp.to, [{id:'__obj__', data:pick(value||{}, sp.keys)}]);
    } else {
      const list = withIds(c, Array.isArray(value)?value:[]);
      failed += await writeRows(c, list.map(x=>({id:x.id, data: sp? omit(x.item, sp.keys) : x.item})));
      failed += await deleteMissing(c, new Set(list.map(x=>x.id)));
      if(sp && sp.canWrite()){
        const priv=list.map(x=>({id:x.id, data:pick(x.item, sp.keys)})).filter(x=>Object.keys(x.data).length);
        failed += await writeRows(sp.to, priv);
      }
    }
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
      LIVE.pending++;
      const prev = LIVE.queue[c] || Promise.resolve();
      const job = prev.then(()=>syncCollection(c, v)).then(failed=>{
        if(failed) toast('⚠️ لم يُحفظ جزء من التعديل — ليس من صلاحيتك أو انقطع الاتصال', true);
      }).catch(e=>{ console.error(e); toast('⚠️ تعذّر الحفظ: '+(e.message||e), true); }).finally(()=>{ LIVE.pending--; });
      LIVE.queue[c]=job; return {ok:true};
    },
    remove: async ()=>({ok:true}),
  };

  /* ---------- live mode adjustments to the app ---------- */
  window.seedTeam = ()=>[]; window.seedClients = ()=>[]; window.seedBookings = ()=>[]; window.seedLeads = ()=>[];
  if(typeof ROLES!=='undefined' && ROLES.ceo && !ROLES.ceo.nav.includes('users')) ROLES.ceo.nav.push('users');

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
    STATE.loaded=false; render();
    await prefetch();
    if(p.role==='client'){
      STATE.currentRole='client'; STATE.currentMemberId=null; STATE.currentMember=null; STATE.clientPortalTab='dashboard';
    } else {
      STATE.currentRole=p.role; STATE.currentMemberId=p.member_id||null;
      STATE.currentMember={id:p.member_id||null, name:p.display_name||LIVE.user.email, email:LIVE.user.email, role:p.role};
      STATE.adminTab=ROLES[p.role].home;
    }
    STATE.view='loading';                                  // keep the loading screen while data arrives
    await loadAll();
    if(p.role==='client'){
      const c=STATE.clients.find(x=>x.id===p.client_id);
      if(!c){ STATE.view='login'; LIVE.authMode='pending'; LIVE.err='لم يُربط حسابك بعميل بعد — تواصل مع الوكالة.'; }
      else { STATE.clientSession=c; STATE.view='client'; }
    } else {
      STATE.view='admin';
      const m=STATE.team.find(x=>x.id===p.member_id); if(m) STATE.currentMember.name=m.name;
      logAudit(null,'تسجيل دخول', ROLES[p.role].label);
    }
    render();
  }
  /* Arabic wording for the auth errors people actually meet */
  const ADD_USER_HINT='أضفه يدوياً: Supabase ← Authentication ← Users ← Add user ← Create new user (بريده + كلمة مرور مؤقتة + Auto Confirm User)، ثم أعطه كلمة المرور المؤقتة؛ النظام يطلب منه اختيار كلمة مرور خاصة عند أول دخول.';
  function authErr(m){
    m=String(m||'');
    if(/Invalid login/i.test(m)) return 'البريد أو كلمة المرور غير صحيحة.';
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
    const {error}=await sb.auth.signInWithOtp({email, options:{shouldCreateUser:true, emailRedirectTo:location.origin+location.pathname}});   /* accounts without an invitation get no access */
    LIVE.err = error? authErr(error.message) : ''; LIVE.msg = error? '' : 'أرسلنا رابط دخول إلى بريدك — افتحه من نفس الجهاز.'; render();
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
    if(mode==='pending') body=`<h2 style="margin:0 0 8px;">حسابك بانتظار التفعيل</h2><p style="color:#67707f;">سجّلت الدخول بنجاح، لكن الإدارة لم تحدد صلاحيتك بعد. تواصل مع الرئيس التنفيذي.</p>${err}<button class="btn btn-ghost" onclick="liveLogout()">خروج</button>`;
    else if(mode==='setpass') body=`<h2 style="margin:0 0 8px;">اختر كلمة مرورك</h2><p style="color:#67707f;">أول دخول — اختر كلمة مرور خاصة بك (8 أحرف على الأقل).</p>${err}
      <div class="field"><label>كلمة المرور الجديدة</label><input id="lv-new1" type="password" autocomplete="new-password"/></div>
      <div class="field"><label>تأكيد كلمة المرور</label><input id="lv-new2" type="password" autocomplete="new-password"/></div>
      <button class="btn btn-primary" style="width:100%;" onclick="liveSetPassword()">حفظ والدخول</button>`;
    else body=`<h2>تسجيل الدخول</h2><p class="lead">للفريق والعملاء — كل شخص يرى ما تسمح به صلاحيته فقط.</p>${err}${msg}
      <div class="field"><label>البريد الإلكتروني</label><input id="lv-email" type="email" autocomplete="username" dir="ltr"/></div>
      <div class="field"><label>كلمة المرور</label><input id="lv-pass" type="password" autocomplete="current-password" dir="ltr" onkeydown="if(event.key==='Enter') liveLogin()"/></div>
      <button class="btn btn-primary" style="width:100%;" onclick="liveLogin()">دخول</button>
      <button class="btn btn-ghost" style="width:100%; margin-top:8px;" onclick="liveMagic()">أول دخول أو نسيت كلمة المرور؟ أرسل لي رابط دخول</button>
      <p class="hint" style="text-align:center;">الدخول للمدعوين فقط — من لم تتم دعوته لا يرى أي بيانات.</p>`;
    const mark = `<div class="brand-mark"><svg viewBox="0 0 100 100" style="width:26px; height:26px;"><circle cx="54" cy="50" r="42" fill="#0f1a2b"/><circle cx="54" cy="50" r="25" fill="none" stroke="#f4c025" stroke-width="6"/><circle cx="54" cy="50" r="9" fill="#f4c025"/><path d="M12,26 L50,50 L12,74 A45 45 0 0 1 12 26 Z" fill="#ffffff"/></svg></div>`;
    return `<div class="login-shell"><div class="login-card single" style="direction:rtl;">
      <div class="login-brand">${mark}<div><b>Gorillas AgencyOS</b><span>نظام تشغيل الوكالة</span></div></div>${body}</div></div>`;
  };

  /* ---------- users & permissions (CEO) ---------- */
  const ROLE_OPTS = ()=>Object.keys(ROLES).map(k=>[k, ROLES[k].label]).concat([['client','عميل (بوابة العميل)']]);
  async function loadUsers(){
    const [p,i]=await Promise.all([sb.from('profiles').select('*').order('created_at'), sb.from('invites').select('*').order('created_at')]);
    LIVE.profiles=p.data||[]; LIVE.invites=i.data||[]; LIVE.usersLoaded=true; render();
  }
  window.renderUsersAdmin = function(){
    if(LIVE.role()!=='ceo') return `<div class="empty"><div class="big">🔒</div>إدارة المستخدمين للرئيس التنفيذي فقط.</div>`;
    if(!LIVE.usersLoaded){ loadUsers(); return `<div class="empty">...جارِ تحميل المستخدمين</div>`; }
    const active=LIVE.profiles, accepted=new Set(active.map(p=>(p.email||'').toLowerCase()));
    const waiting=LIVE.invites.filter(i=>!accepted.has(i.email.toLowerCase()));
    const memberOpts = sel => `<option value="__new__">➕ إنشاء ملف موظف جديد</option>${STATE.team.map(m=>`<option value="${m.id}" ${sel===m.id?'selected':''}>${esc(m.name)} — ${deptLabel(m.role)}</option>`).join('')}`;
    return `<div class="page-head"><div><h2>🔑 المستخدمون والصلاحيات</h2><div class="sub">دعوة الفريق والعملاء وتحديد صلاحية كل شخص — الصلاحيات مطبّقة على قاعدة البيانات نفسها</div></div></div>
    <div class="card"><h3>✉️ دعوة مستخدم جديد</h3><div class="form-grid">
      <div class="field"><label>الاسم</label><input id="iv-name"/></div>
      <div class="field"><label>البريد الإلكتروني</label><input id="iv-email" type="email" dir="ltr"/></div>
      <div class="field"><label>الصلاحية</label><select id="iv-role" onchange="document.getElementById('iv-mwrap').style.display=this.value==='client'?'none':''; document.getElementById('iv-cwrap').style.display=this.value==='client'?'':'none';">${ROLE_OPTS().filter(([k])=>k!=='ceo').map(([k,v])=>`<option value="${k}">${v}</option>`).join('')}</select></div>
      <div class="field" id="iv-mwrap"><label>ملف الموظف</label><select id="iv-member">${memberOpts('')}</select></div>
      <div class="field" id="iv-cwrap" style="display:none;"><label>العميل</label><select id="iv-client">${STATE.clients.map(c=>`<option value="${c.id}">${esc(c.company)}</option>`).join('')}</select></div></div>
      <button class="btn" onclick="liveInvite()">إرسال الدعوة</button>
      <p class="hint">يصل للشخص رابط دخول على بريده، يختار كلمة مروره، ويدخل بالصلاحية المحددة فقط. إن لم يصله البريد: Supabase ← Authentication ← Users ← Add user ← Create new user بنفس البريد وكلمة مرور مؤقتة مع Auto Confirm User — الصلاحية تُطبَّق تلقائياً، ويختار كلمة مروره عند أول دخول.</p></div>
    ${waiting.length?`<div class="card"><h3>⏳ دعوات لم تُقبل بعد (${waiting.length})</h3>${bizTable(['الاسم','البريد','الصلاحية',''], waiting.map(i=>`<tr><td>${esc(i.display_name||'—')}</td><td dir="ltr">${esc(i.email)}</td><td>${esc((ROLE_OPTS().find(r=>r[0]===i.role)||[0,i.role])[1])}</td><td><button class="btn btn-sm btn-ghost" onclick="liveResend('${esc(i.email)}')">إعادة الإرسال</button> <button class="btn btn-sm btn-danger-ghost" onclick="liveCancelInvite('${esc(i.email)}')">إلغاء</button></td></tr>`))}</div>`:''}
    <div class="card"><h3>👥 الحسابات (${active.length})</h3>${bizTable(['الاسم','البريد','الصلاحية','مرتبط بـ','الحالة',''], active.map(p=>`<tr class="${!p.role||!p.active?'var-unfav':''}"><td>${esc(p.display_name||'—')}</td><td dir="ltr">${esc(p.email||'')}</td>
      <td>${p.user_id===LIVE.user.id?'الرئيس التنفيذي (أنت)':`<select onchange="liveSetRole('${p.user_id}', this.value)"><option value="">— بلا صلاحية —</option>${ROLE_OPTS().map(([k,v])=>`<option value="${k}" ${p.role===k?'selected':''}>${v}</option>`).join('')}</select>`}</td>
      <td>${p.role==='client'?esc((STATE.clients.find(c=>c.id===p.client_id)||{}).company||'⚠️ غير مربوط'):esc(p.member_id?memberName(p.member_id):(p.role && p.role!=='ceo'?'⚠️ بلا ملف موظف':'—'))}</td>
      <td>${!p.role?'<span class="badge internal">بانتظار صلاحية</span>':(p.active?'<span class="badge client-visible">نشط</span>':'<span class="badge risk">موقوف</span>')}</td>
      <td>${p.user_id===LIVE.user.id?'':`<button class="btn btn-sm ${p.active?'btn-danger-ghost':''}" onclick="liveToggleActive('${p.user_id}', ${!p.active})">${p.active?'إيقاف الدخول':'إعادة التفعيل'}</button>`}</td></tr>`))}
      <p class="hint">إيقاف الدخول يمنع الشخص من رؤية أي بيانات فوراً. عند مغادرة موظف: أوقف دخوله هنا، ثم نفّذ «إنهاء الخدمة» من الموارد البشرية لنقل عملائه وسحب صلاحيات المنصات.</p></div>
    <div class="card"><h3>💾 نسخة احتياطية</h3><p class="hint" style="margin-top:0;">قاعدة البيانات تُنسخ تلقائياً لدى Supabase. يمكنك أيضاً تنزيل نسخة كاملة بصيغة JSON في أي وقت.</p><button class="btn btn-sm btn-ghost" onclick="liveExport()">⬇️ تنزيل نسخة كاملة</button></div>`;
  };
  window.liveInvite = async function(){
    const g=id=>(document.getElementById(id)||{}).value||'';
    const name=g('iv-name').trim(), email=g('iv-email').trim().toLowerCase(), role=g('iv-role');
    if(!name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)){ alert('اكتب الاسم وبريداً صحيحاً.'); return; }
    let member_id=null, client_id=null;
    if(role==='client'){ client_id=g('iv-client'); if(!client_id){ alert('أضف العميل أولاً من «العملاء» ثم ادعُه.'); return; } }
    else {
      member_id=g('iv-member');
      if(member_id==='__new__'){
        const m={id:uid('m'), name, role, phone:'', email, active:true, capacityMax:10, currentLoad:0, hourlyCost:5, employmentType: role==='photographer'?'Freelancer':'Full-time',
          monthlySalary:0, perSessionCost: role==='photographer'?fin().photoSessionRate:0, salaryChecked:true, level:'متوسط', hireDate:today(),
          onboarding:{startedAt:today(), items:[...ONBOARDING_ITEMS.common, ...(ONBOARDING_ITEMS[role]||[])].map(t=>({t, done:false}))}};
        if(role==='photographer') m.maxPerMonth=30;
        STATE.team.push(m); saveTeam(); member_id=m.id;
      }
    }
    const {error}=await sb.from('invites').upsert({email, display_name:name, role, member_id, client_id});
    if(error){ alert('تعذّر حفظ الدعوة: '+error.message); return; }
    const r=await sb.auth.signInWithOtp({email, options:{shouldCreateUser:true, emailRedirectTo:location.origin+location.pathname}});
    logAudit(null,'دعوة مستخدم', `${name} — ${role}`);
    toast(r.error?('الدعوة محفوظة والصلاحية جاهزة، لكن البريد لم يُرسل. '+authErr(r.error.message)):'✅ أُرسلت الدعوة إلى '+email, !!r.error);
    await loadUsers();
  };
  window.liveResend = async function(email){ const r=await sb.auth.signInWithOtp({email, options:{shouldCreateUser:true, emailRedirectTo:location.origin+location.pathname}}); toast(r.error?authErr(r.error.message):'✅ أُعيد الإرسال', !!r.error); };
  window.liveCancelInvite = async function(email){ if(!confirm('إلغاء دعوة '+email+'؟')) return; await sb.from('invites').delete().eq('email',email); await loadUsers(); };
  window.liveSetRole = async function(uidv, role){
    const p=LIVE.profiles.find(x=>x.user_id===uidv); if(!p) return;
    if(!confirm(`تغيير صلاحية ${p.email} إلى «${role?(ROLE_OPTS().find(r=>r[0]===role)||[0,role])[1]:'بلا صلاحية'}»؟`)){ render(); return; }
    const patch={role:role||null};
    if(role && role!=='client' && !p.member_id){ const m=STATE.team.find(x=>(x.email||'').toLowerCase()===(p.email||'').toLowerCase()); if(m) patch.member_id=m.id; }
    const {error}=await sb.from('profiles').update(patch).eq('user_id',uidv);
    if(error){ alert(error.message); } else logAudit(null,'تغيير صلاحية مستخدم', `${p.email}: ${role||'—'}`);
    await loadUsers();
  };
  window.liveToggleActive = async function(uidv, val){
    const p=LIVE.profiles.find(x=>x.user_id===uidv); if(!p) return;
    if(!confirm(`${val?'إعادة تفعيل':'إيقاف'} دخول ${p.email}؟`)) return;
    const {error}=await sb.from('profiles').update({active:val}).eq('user_id',uidv);
    if(error) alert(error.message); else logAudit(null, val?'إعادة تفعيل مستخدم':'إيقاف دخول مستخدم', p.email);
    await loadUsers();
  };
  window.liveExport = function(){
    const out={exportedAt:new Date().toISOString(), by:LIVE.user&&LIVE.user.email, data:{}};
    Object.entries(STATE_KEY).forEach(([c,k])=>{ out.data[c]=STATE[k]; });
    const blob=new Blob([JSON.stringify(out,null,1)],{type:'application/json'}); const a=document.createElement('a');
    a.href=URL.createObjectURL(blob); a.download='gorillas-agencyos-backup-'+today()+'.json'; a.click();
  };

  /* ---------- keep everyone's screen fresh (no overwrite while typing) ---------- */
  ['keydown','input','mousedown','touchstart'].forEach(ev=>document.addEventListener(ev, ()=>{ LIVE.lastInput=Date.now(); }, true));
  async function refresh(){
    if(!LIVE.profile || !STATE.loaded || STATE.view==='login') return;
    if(LIVE.pending>0 || Date.now()-LIVE.lastInput<25000) return;
    const a=document.activeElement; if(a && /INPUT|TEXTAREA|SELECT/.test(a.tagName)) return;
    if(document.querySelector('details[open]')) return;
    try{
      await prefetch();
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
