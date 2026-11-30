/* UniMarket – most mezi aplikací a Supabase (databáze, přihlášení, fotky).
   Aplikace volá stejné funkce jako v Claude (window.claude.use("db"/"assets")),
   tady se překládají na Supabase REST API. Přihlášení je skutečné (Supabase Auth). */
(function(){
  "use strict";
  var CFG = window.UNIMARKET_CONFIG || {};
  var URL_ = String(CFG.SUPABASE_URL || "").replace(/\/+$/, ""), KEY = String(CFG.SUPABASE_KEY || "");
  var configured = /^https?:\/\/.+/.test(URL_) && KEY && !/DOPLN/.test(URL_ + KEY);
  var SKEY = "unimarket_sb", BUCKET = "photos", POLL_MS = 5000;

  /* ---------- session ---------- */
  var sess = null;
  try{ sess = JSON.parse(localStorage.getItem(SKEY) || "null"); }catch(e){ sess = null; }
  function keep(s){ sess = s; try{ s ? localStorage.setItem(SKEY, JSON.stringify(s)) : localStorage.removeItem(SKEY); }catch(e){} }
  function fromAuth(d){ return {access_token:d.access_token, refresh_token:d.refresh_token,
    expires_at:Date.now() + ((d.expires_in || 3600) - 60) * 1000, email:String((d.user && d.user.email) || "").toLowerCase()}; }
  function err(code, msg){ var e = new Error(msg || code); e.code = code; return e; }

  async function raw(path, opt){
    opt = opt || {}; var h = Object.assign({apikey:KEY}, opt.headers || {});
    var r; try{ r = await fetch(URL_ + path, Object.assign({}, opt, {headers:h})); }catch(e){ throw err("unavailable"); }
    var txt = await r.text(), body = null; try{ body = txt ? JSON.parse(txt) : null; }catch(e){ body = txt; }
    if(!r.ok){ var m = body && (body.msg || body.message || body.error_description || body.error) || ("HTTP " + r.status);
      var c = r.status === 401 || r.status === 403 || /row-level security|permission/i.test(String(m)) ? "invalid_argument" : "unavailable";
      var e = err(c, m); e.status = r.status; e.body = body; throw e; }
    return body;
  }
  var refreshing = null;
  async function token(){
    if(!sess) return null;
    if(Date.now() < sess.expires_at) return sess.access_token;
    if(!refreshing) refreshing = raw("/auth/v1/token?grant_type=refresh_token", {method:"POST",
        headers:{"Content-Type":"application/json"}, body:JSON.stringify({refresh_token:sess.refresh_token})})
      .then(function(d){ keep(fromAuth(d)); return sess.access_token; },
            function(e){ if(e.status >= 400 && e.status < 500) keep(null); return null; })
      .finally(function(){ refreshing = null; });
    return refreshing;
  }
  async function api(path, opt){
    opt = opt || {}; var t = await token(), h = Object.assign({}, opt.headers || {});
    if(t) h.Authorization = "Bearer " + t;
    return raw(path, Object.assign({}, opt, {headers:h}));
  }

  /* ---------- auth used by the app ---------- */
  async function role(){
    try{ var r = await api("/rest/v1/admins?select=email&email=eq." + encodeURIComponent(sess.email));
      return Array.isArray(r) && r.length ? "admin" : "user"; }catch(e){ return "user"; }
  }
  var SB = {
    configured: configured,
    /* {email, role} or null */
    login: async function(email, pw){
      try{ var d = await raw("/auth/v1/token?grant_type=password", {method:"POST",
          headers:{"Content-Type":"application/json"}, body:JSON.stringify({email:email, password:pw})});
        keep(fromAuth(d)); return {email:sess.email, role:await role()};
      }catch(e){ if(e.status === 400 || e.status === 401 || e.status === 422) return null; throw e; }
    },
    /* {ok:true, email, role} | {exists:true} | throws */
    register: async function(email, pw){
      var d;
      try{ d = await raw("/auth/v1/signup", {method:"POST", headers:{"Content-Type":"application/json"},
          body:JSON.stringify({email:email, password:pw})}); }
      catch(e){ var m = String(e.message || "");
        if(/already|registered|exists/i.test(m)) return {exists:true};
        if(/password/i.test(m)) throw err("weak_password", m);
        throw e; }
      if(!d || !d.access_token){
        /* Supabase vrátí uživatele bez přihlášení, když je zapnuté „Confirm email“, nebo když e-mail už existuje */
        if(d && d.user && Array.isArray(d.user.identities) && d.user.identities.length === 0) return {exists:true};
        throw err("confirm_on", "Confirm email is on");
      }
      keep(fromAuth(d)); return {ok:true, email:sess.email, role:await role()};
    },
    /* re-check the stored session with the server: {email, role} or null */
    whoami: async function(){
      if(!sess) return null;
      try{ var u = await api("/auth/v1/user"); if(!u || !u.email) return null;
        return {email:String(u.email).toLowerCase(), role:await role()}; }
      catch(e){ if(e.status === 401 || e.status === 403){ keep(null); } return e.status ? null : {email:sess.email, role:"user", offline:true}; }
    },
    logout: function(){ var s = sess; keep(null);
      if(s) raw("/auth/v1/logout", {method:"POST", headers:{Authorization:"Bearer " + s.access_token}}).catch(function(){}); },
    email: function(){ return sess ? sess.email : null; },
    blobUrl: function(id){ return URL_ + "/storage/v1/object/public/" + BUCKET + "/" + id; }
  };
  window.SB = SB;

  /* ---------- db: documents stored in table docs(col, id, data) ---------- */
  function split(path){ var p = String(path).split("/"); return {col:p[0], id:p.slice(1).join("/")}; }
  function q(col, id){ return "/rest/v1/docs?col=eq." + encodeURIComponent(col) + (id != null ? "&id=eq." + encodeURIComponent(id) : ""); }
  function snapOf(id, data){ return {id:id, exists:!!data, data:function(){ return data ? JSON.parse(JSON.stringify(data)) : undefined; }}; }
  function docRef(col, id){
    return {
      id: id,
      get: async function(){ var r = await api(q(col, id) + "&select=id,data"); return snapOf(id, r && r[0] ? r[0].data : null); },
      set: async function(data){
        await api("/rest/v1/docs", {method:"POST", headers:{"Content-Type":"application/json", Prefer:"return=minimal"},
          body:JSON.stringify({col:col, id:id, data:data})}); poke(col); },
      update: async function(patch){
        var r = await api(q(col, id) + "&select=data"); if(!r || !r[0]) throw err("not_found");
        var data = Object.assign({}, r[0].data, patch);
        var out = await api(q(col, id), {method:"PATCH", headers:{"Content-Type":"application/json", Prefer:"return=representation"},
          body:JSON.stringify({data:data})});
        if(!Array.isArray(out) || !out.length) throw err("invalid_argument", "not allowed");
        poke(col); },
      delete: async function(){
        var out = await api(q(col, id), {method:"DELETE", headers:{Prefer:"return=representation"}});
        if(!Array.isArray(out) || !out.length) throw err("invalid_argument", "not allowed");
        poke(col); }
    };
  }
  var watchers = {};
  function poke(col){ var w = watchers[col]; if(w) w.forEach(function(f){ f(); }); }
  function collection(col){
    return {
      doc: function(id){ return docRef(col, id); },
      onSnapshot: function(cb, onErr){
        var stop = false, busy = false, last = null, failed = 0;
        async function load(){
          if(stop || busy) return; busy = true;
          try{ var r = await api(q(col) + "&select=id,data");
            failed = 0; var sig = JSON.stringify(r);
            if(sig !== last){ last = sig; cb({docs:(r || []).map(function(x){ return snapOf(x.id, x.data); })}); }
          }catch(e){ if(++failed === 1 && last === null && onErr) onErr(e); }
          busy = false;
        }
        (watchers[col] = watchers[col] || []).push(load);
        load(); var iv = setInterval(function(){ if(!document.hidden) load(); }, POLL_MS);
        return function(){ stop = true; clearInterval(iv); watchers[col] = (watchers[col] || []).filter(function(f){ return f !== load; }); };
      }
    };
  }
  var db = { doc: function(path){ var p = split(path); return docRef(p.col, p.id); }, collection: collection };

  /* ---------- assets: photos in Storage bucket "photos" ---------- */
  function hex32(){ var a = new Uint8Array(16); crypto.getRandomValues(a);
    return Array.prototype.map.call(a, function(b){ return ("0" + b.toString(16)).slice(-2); }).join(""); }
  var assets = {
    upload: async function(blob, opt){
      var id = hex32();
      await api("/storage/v1/object/" + BUCKET + "/" + id, {method:"POST",
        headers:{"Content-Type":(opt && opt.type) || blob.type || "image/jpeg", "x-upsert":"false"}, body:blob});
      return {id:id, url:SB.blobUrl(id)}; },
    delete: async function(id){
      await api("/storage/v1/object/" + BUCKET + "/" + id, {method:"DELETE"}); }
  };

  window.claude = { use: function(name){
    if(!configured) return Promise.resolve(null);
    return Promise.resolve(name === "db" ? db : name === "assets" ? assets : null); } };
})();
