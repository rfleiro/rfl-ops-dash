/* ─────────────────────────────────────────────────────────────────────────────
   DashCore — shared engine for all dashboards in this repo.

   DATA MODEL — three layers, read in this order
   ─────────────────────────────────────────────
     1. brief      <briefPath>          generated each morning by Claude.
                                        Read-only for the dashboard.
     2. journal    <changesPath>        written ONLY by the dashboard.
                                        Every edit lands here, never in issues.
     3. local      localStorage         edits not yet pushed to the journal.

   Effective state = brief, overlaid with journal, overlaid with local.

   OFFLINE: every successful load caches {brief, journal, journalSha} to
   localStorage (K("cache")). If a fetch fails with a network-level error
   (api() tags these e.offline=true — distinct from 401/404/403/409 which are
   real problems, not connectivity), the dashboard falls back to that cache and
   sets `offline=true`, rather than showing a hard error. Local edits (layer 3
   above) still queue normally while offline — nothing new there, `S` was
   already localStorage-persisted. What's new is quiet auto-sync: push(true)
   retries the write in the background (no modal) on reconnect — via the
   `online` event, on tab refocus, and a 60s interval backstop — instead of
   requiring the user to notice and click Save again.

   The dashboard never writes to issues. Claude applies the journal to issues at
   end of day, then clears it and regenerates the brief. That keeps a single
   writer to the issue tracker, so a reload can never show a stale or
   contradictory view, and edits survive across devices.

   Journal shape:
     { date, updated,
       changes: { "<issue#>": {done:true, log:"…", newDate:"YYYY-MM-DD"} },
       created: [ {cid, title, topic, due, note} ] }

   Manifest:
     id, title, briefPath, changesPath, topics, topicColors,
     sections:[{label,filter,allowNew}], dateField:{default,person}
   ───────────────────────────────────────────────────────────────────────────── */
"use strict";

window.DashCore = (function(){


const API = "https://api.github.com";
const BUILD = "20261225-1320";

let M       = null;
let REPO    = "";
let TOKEN   = "";
let view    = "boot";      // setup | loading | ready | error
let errMsg  = "";
let BRIEF   = null;
let J       = null;        // journal (server)
let J_SHA   = null;        // journal file sha, null when it doesn't exist yet
let J_STALE = null;        // date of an unapplied journal from an earlier day; saving is refused while set
let ORPHANS = [];          // unsaved edits found on this device under an earlier brief's date
let S       = {ch:{},nt:[],rm:[],bd:[],bdrm:[],ib:{}};   // local, unpushed
let panels  = {};
let bdPanels = {};
let showNF  = false;
let showBD  = false;
let saving  = false;
let saveRes = null;
let lastLoad= null;
let hideSettled = true;
let COLL = {};
let WDISM = {};
let subForms = {};
let offline = false;   // true when the current view is served from local cache, not GitHub
let cacheTs = null;    // Date of the cached brief/journal, when offline
const TODAY = (()=>{const d=new Date(); return d.getFullYear()+"-"+String(d.getMonth()+1).padStart(2,"0")+"-"+String(d.getDate()).padStart(2,"0");})();

// ── mic state ────────────────────────────────────────────────────────────────
let _mic = null;
let _micActive = false;
let _micLang = "es-ES";
let _micFinal = "";
let _micBase  = "";

// ── storage, namespaced per dashboard ────────────────────────────────────────
function K(s){ return "dash:" + M.id + ":" + s; }
function ls(k){ try{ return localStorage.getItem(k); }catch(e){ return null; } }
function lsSet(k,v){ try{ localStorage.setItem(k,v); }catch(e){} }
function lsDel(k){ try{ localStorage.removeItem(k); }catch(e){} }

// ── icons ────────────────────────────────────────────────────────────────────
const IC = {
  check:`<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`,
  msg:`<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>`,
  cal:`<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>`,
  ext:`<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>`,
  x:`<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`,
  plus:`<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>`,
  warn:`<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>`,
  refresh:`<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>`,
  up:`<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>`,
  eye:`<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>`,
  eyeOff:`<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>`,
  ok:`<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`,
  bad:`<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`,
  load:`<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>`,
  back:`<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>`,
  star:`<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>`,
  starOn:`<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>`,
  moon:`<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>`,
  moonOn:`<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>`,
  clock:`<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 14"/></svg>`,
  edit:`<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>`,
  chevDown:`<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>`,
  chevRight:`<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>`,
};

// ── helpers ──────────────────────────────────────────────────────────────────
function esc(s){ return String(s==null?"":s).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c])); }
// jsa(): a value used as a string argument inside an on*="" attribute. HTML escaping alone
// is not enough there, because the browser decodes entities before running the code.
function jsa(v){ return esc(JSON.stringify(String(v==null?"":v))); }
// safeUrl(): links taken from data may only use these schemes (blocks javascript:, data:).
function safeUrl(u){ u=String(u==null?"":u).trim(); return /^(https?:|mailto:|msteams:)/i.test(u)?u:""; }
function dc(d){ if(!d) return ""; if(d<TODAY) return "overdue"; if(d===TODAY) return "today"; return ""; }
function fd(d){ if(!d) return ""; const p=String(d).split("-"); return esc(p[2]+"/"+p[1]); }
function hhmm(d){ return d.toLocaleTimeString("en-GB",{hour:"2-digit",minute:"2-digit"}); }
function tc(t){ return (M.topicColors && M.topicColors[t]) || {bg:"#eee",tx:"#555"}; }
function ttag(t){ const c=tc(t); return "<span class='tag' style='background:"+c.bg+";color:"+c.tx+"'>"+esc(t)+"</span>"; }
// Issue numbers are written unquoted into handlers and ids, so force them to be integers.
function cleanBrief(b){
  const num=function(o){ if(o && o.number!=null) o.number=parseInt(o.number,10)||0; };
  const arr=function(a){ return Array.isArray(a)?a:[]; };
  if(b){ arr(b.items).forEach(function(i){ num(i); arr(i&&i.subtasks).forEach(num); }); arr(b.key_tasks).forEach(num); }
  return b;
}
function emptyJournal(date){ return {date:date, updated:null, changes:{}, created:[], braindump:[], inbox:{}}; }
// Keys this dashboard does not own are carried through every save untouched.
// "days" (the key task and stars of each day) is not an edit waiting to be applied,
// and "focus" is a retired key: neither counts as unapplied content.
const OWN_KEYS = ["date","updated","changes","created","braindump","inbox","days"];
function foreignHasContent(j){
  return Object.keys(j || {}).some(function(k){
    if(OWN_KEYS.indexOf(k) >= 0) return false;
    const v = j[k];
    if(v == null) return false;
    if(k === "focus") return false;
    if(typeof v === "object") return Object.keys(v).length > 0;
    return v !== "" && v !== false;
  });
}
function journalHasContent(j){
  return !!(Object.keys(j.changes||{}).length || (j.created||[]).length || (j.braindump||[]).length
    || Object.keys(j.inbox||{}).length || foreignHasContent(j));
}

// ── offline read cache ───────────────────────────────────────────────────────
// Mirrors the last successful brief+journal fetch so the dashboard can still
// render (read-only accuracy-wise — local edits still queue normally) when
// GitHub is unreachable. Never the source of truth; only a fallback used when
// api() reports a network-level failure (e.offline), not an auth/404/rate error.
function cacheKey(){ return K("cache"); }
function saveCache(){
  if(!BRIEF) return;
  try{ lsSet(cacheKey(), JSON.stringify({brief:BRIEF, journal:J, journalSha:J_SHA, ts:Date.now()})); }catch(e){}
}
function loadCache(){
  try{
    const raw = ls(cacheKey());
    if(!raw) return false;
    const c = JSON.parse(raw);
    if(!c || !c.brief) return false;
    BRIEF = cleanBrief(c.brief);
    BRIEF.items    = BRIEF.items    || [];
    BRIEF.key_tasks = Array.isArray(BRIEF.key_tasks) ? BRIEF.key_tasks : [];
    BRIEF.calendar = BRIEF.calendar || [];
    BRIEF.meta     = BRIEF.meta     || {};
    BRIEF.meta.warnings = BRIEF.meta.warnings || [];
    J     = c.journal || emptyJournal(BRIEF.date);
    J_SHA = c.journalSha || null;
    cacheTs = c.ts ? new Date(c.ts) : null;
    return true;
  }catch(e){ return false; }
}

// ── local layer ──────────────────────────────────────────────────────────────
function localKey(){ return K("local:" + (BRIEF ? BRIEF.date : "none")); }
function loadLocal(){
  try{ S = JSON.parse(ls(localKey())) || {}; }catch(e){ S = {}; }
  S.ch = S.ch || {}; S.nt = S.nt || []; S.rm = S.rm || [];
  S.bd = S.bd || []; S.bdrm = S.bdrm || []; S.ib = S.ib || {};
}
function saveLocal(){ lsSet(localKey(), JSON.stringify(S)); }

// ── effective state: journal overlaid with local ─────────────────────────────
const FIELDS = ["done","log","reminder","deadline","tasks"];
function jch(n){ return (J && J.changes[String(n)]) || {}; }
function lch(n){ return S.ch[String(n)] || {}; }
function eff(n){
  const out = Object.assign({}, jch(n));
  const l = lch(n);
  FIELDS.forEach(function(f){
    if(!(f in l)) return;
    const v = l[f];
    if(v === false || v === null) delete out[f];
    else out[f] = v;
  });
  return out;
}

// ── snooze: dashboard-only, and only for today ───────────────────────────────
// Hides a card from the section list for the rest of the day. Date-scoped,
// never reaches GitHub. Resets every morning like stars.
let SNOOZE = {};
function snoozeKey(){ return K("snooze:" + (BRIEF ? BRIEF.date : "none")); }
function loadSnooze(){ try{ SNOOZE = JSON.parse(ls(snoozeKey())) || {}; }catch(e){ SNOOZE = {}; } }
function isSnoozed(n){ return !!SNOOZE[String(n)]; }
function toggleSnooze(n){
  const k = String(n);
  if(SNOOZE[k]) delete SNOOZE[k]; else SNOOZE[k] = true;
  lsSet(snoozeKey(), JSON.stringify(SNOOZE));
  render();
}
function unsnoozeSection(nums){
  nums.forEach(function(n){ delete SNOOZE[String(n)]; });
  lsSet(snoozeKey(), JSON.stringify(SNOOZE));
  render();
}

// ── today: the day's key task and the starred cards ──────────────────────────
// A star says "this is what I'm on today", and the key task is the one thing the
// day is for. Both are kept in the journal under "days", one entry per calendar
// day, so every device shows the same list and the end of day can still read the
// pick of a day that has passed. They are never written to the issues. This page
// reads and writes only today's entry; other days are carried through untouched.
// Shape: days[YYYY-MM-DD] = {key: null | {number, title}, stars:[n]}.
function jToday(){ const d = J && J.days; return (d && typeof d === "object" && d[TODAY]) || null; }
function normToday(t){
  t = t || {};
  const k = t.key, n = k ? (parseInt(k.number,10)||0) : 0;
  return {
    key: n > 0 ? {number:n, title:String(k.title||"")} : null,
    stars: (Array.isArray(t.stars) ? t.stars : []).map(function(n){ return parseInt(n,10)||0; }).filter(function(n){ return n > 0; })
  };
}
function effToday(){ return normToday((S.td && S.td.date === TODAY) ? S.td : jToday()); }
function todayDirty(){
  return !!(S.td && S.td.date === TODAY) && JSON.stringify(normToday(S.td)) !== JSON.stringify(normToday(jToday()));
}
function setToday(t){ S.td = {date:TODAY, key:t.key, stars:t.stars}; saveLocal(); render(); }
function isStarred(n){ return effToday().stars.indexOf(parseInt(n,10)||0) >= 0; }
function toggleStar(n){
  n = parseInt(n,10)||0;
  const t = effToday(), stars = t.stars.slice(), i = stars.indexOf(n);
  if(i >= 0) stars.splice(i,1); else stars.push(n);
  setToday({key:t.key, stars:stars});
}
// tap a key issue to make it today's key task; tap it again to clear
function pickKey(number, title){
  number = parseInt(number,10)||0;
  const t = effToday();
  const same = t.key && t.key.number === number;
  setToday({key: same ? null : {number:number, title:String(title||"")}, stars:t.stars});
}
// stars on new items that have no issue number yet stay on the device
let STAR = {};
function starKey(){ return K("star:" + (BRIEF ? BRIEF.date : "none")); }
function loadStars(){ try{ STAR = JSON.parse(ls(starKey())) || {}; }catch(e){ STAR = {}; } }
// inbox items come from the brief and have no issue number; the journal records
// only what was decided about them: converted to a task, or dismissed.
function jib(id){ return (J && J.inbox && J.inbox[id]) || null; }
function lib(id){ return (id in S.ib) ? S.ib[id] : undefined; }
function effIb(id){
  const l = lib(id);
  if(l === undefined) return jib(id);
  return (l === null) ? null : l;          // explicit null = undo the decision
}
function inboxItems(){ return (BRIEF && BRIEF.inbox) || []; }
// brief writes inbox entries with `summary`; older briefs used `subject`.
// Accept either, and never return undefined — .length on undefined kills render().
function ibTitle(x){ return String((x && (x.subject || x.summary || x.id)) || ""); }
function effBraindump(){
  const fromJ = (J ? J.braindump : []).filter(b => S.bdrm.indexOf(b.id) === -1)
                                      .map(b => Object.assign({}, b, {queued:true}));
  const fromL = S.bd.map(b => Object.assign({}, b, {queued:false}));
  return fromJ.concat(fromL).sort((a,b) => String(b.ts).localeCompare(String(a.ts)));
}
function effCreated(){
  const fromJ = (J ? J.created : []).filter(c => S.rm.indexOf(c.cid) === -1)
                                    .map(c => Object.assign({}, c, {queued:true}));
  const fromL = S.nt.map(c => Object.assign({}, c, {queued:false}));
  return fromJ.concat(fromL);
}
// how many edits are sitting unpushed in localStorage
function localCount(){
  let n = 0;
  Object.keys(S.ch).forEach(function(k){
    const j = jch(k), l = S.ch[k];
    FIELDS.forEach(function(f){
      if(!(f in l)) return;
      const v = l[f], had = (f in j);
      if(v === false || v === null){ if(had) n++; }
      else if(j[f] !== v) n++;
    });
  });
  let ib = 0;
  Object.keys(S.ib).forEach(function(id){
    const l = S.ib[id], j = jib(id);
    if(l === null){ if(j) ib++; }
    else if(!j || j.status !== l.status) ib++;
  });
  return n + S.nt.length + S.rm.length + S.bd.length + S.bdrm.length + ib + (todayDirty() ? 1 : 0);
}
// how many edits are in the journal, waiting for Claude
function queuedCount(){
  if(!J) return 0;
  let n = 0;
  Object.keys(J.changes).forEach(k => { n += Object.keys(J.changes[k]).filter(f=>FIELDS.indexOf(f)>=0).length; });
  return n + J.created.length + J.braindump.length + Object.keys(J.inbox||{}).length;
}
function setCh(n,p){
  const key = String(n);
  S.ch[key] = Object.assign({}, lch(key), p);
  saveLocal(); render();
}
function toggleTask(n, text){
  const item = BRIEF ? (BRIEF.items||[]).find(function(i){ return i.number===n; })||{} : {};
  const orig  = (item.tasks||[]).find(function(t){ return t.text===text; });
  const origDone = orig ? orig.done : false;
  const cur  = eff(n).tasks || {};
  const curDone = (text in cur) ? cur[text] : origDone;
  const next = Object.assign({}, cur);
  next[text] = !curDone;
  setCh(n, {tasks: next});
}

// ── settled / hide ───────────────────────────────────────────────────────────
function isSettled(item){ const c = eff(item.number); return !!(c.done || (c.reminder && c.reminder > TODAY)); }
function settledCount(){ return BRIEF ? BRIEF.items.filter(isSettled).length : 0; }
function toggleHide(){
  hideSettled = !hideSettled;
  lsSet(K("hide"), hideSettled ? "1" : "0");
  render();
}
function collKey(){ return K("coll"); }
function loadColl(){ try{ COLL = JSON.parse(ls(collKey())) || {}; }catch(e){ COLL = {}; } }
function isCollapsed(id){ return !!COLL[id]; }
function isSubCollapsed(n){ return !COLL["sub-"+n]; }
function toggleSection(id){ COLL[id] = !COLL[id]; lsSet(collKey(), JSON.stringify(COLL)); render(); }
function wdismKey(){ return K("wdism:"+(BRIEF?BRIEF.date:"none")); }
function loadWdism(){ try{ WDISM = JSON.parse(ls(wdismKey())) || {}; }catch(e){ WDISM = {}; } }
function dismissWarn(i){ WDISM[i]=true; lsSet(wdismKey(),JSON.stringify(WDISM)); render(); }
function toggleSubForm(n){ subForms[n]=!subForms[n]; render(); }
function addSubtask(n){
  const el = document.getElementById("sf-"+n);
  const title = el ? el.value.trim() : "";
  if(!title) return;
  const par = BRIEF ? BRIEF.items.find(function(i){ return i.number===n; }) : null;
  S.nt.push({ cid:cid(), title:title, topic:(par?par.topic:"paper"), due:null, parent:"#"+n });
  subForms[n] = false;
  saveLocal(); render();
}
function secChev(id){ return "<button class='sec-chev' onclick='DashCore.toggleSection(\""+id+"\")' title='"+(isCollapsed(id)?"Expand":"Collapse")+"'>"+(isCollapsed(id)?IC.chevRight:IC.chevDown)+"</button>"; }

// ── GitHub API ───────────────────────────────────────────────────────────────
async function api(path, method, body){
  const h = {
    "Authorization":"Bearer " + TOKEN,
    "Accept":"application/vnd.github+json",
    "X-GitHub-Api-Version":"2022-11-28"
  };
  if(body) h["Content-Type"] = "application/json";
  let r;
  try{
    r = await fetch(API + path, {method:method||"GET", headers:h, body: body?JSON.stringify(body):undefined, cache:"no-store"});
  }catch(e){ const off = new Error("Can't reach GitHub. Check your connection."); off.offline = true; throw off; }
  if(!r.ok){
    let msg = String(r.status);
    try{ const j = await r.json(); if(j && j.message) msg += " · " + j.message; }catch(e){}
    if(r.status===401) msg = "401 · Token invalid or revoked.";
    if(r.status===404) msg = "404 · Not found. Check the configured repo and that the token has access.";
    if(r.status===403) msg += " · Insufficient permissions, or rate limited.";
    if(r.status===409 || r.status===422) msg = String(r.status) + " · Conflict — someone else changed the journal. Reload and try again.";
    throw new Error(msg);
  }
  return r.status===204 ? null : r.json();
}
function b64utf8(b64){
  const bin = atob(String(b64).replace(/\s/g,""));
  const b = new Uint8Array(bin.length);
  for(let i=0;i<bin.length;i++) b[i]=bin.charCodeAt(i);
  return new TextDecoder("utf-8").decode(b);
}
function utf8b64(str){
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for(let i=0;i<bytes.length;i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

// ── load ─────────────────────────────────────────────────────────────────────
async function fetchJournal(){
  try{
    const f = await api("/repos/"+REPO+"/contents/"+M.changesPath+"?ref=HEAD&t="+Date.now());
    J_SHA = f.sha;
    const parsed = JSON.parse(b64utf8(f.content));
    parsed.changes   = parsed.changes   || {};
    parsed.created   = parsed.created   || [];
    parsed.braindump = parsed.braindump || [];
    parsed.inbox     = parsed.inbox     || {};
    J_STALE = null;
    if(parsed.date === BRIEF.date || (parsed.date && parsed.date > BRIEF.date)){
      // this brief's journal, or one started today while the brief is still an older one
      J = parsed;
    }else{
      // A journal from an earlier day. If it still holds anything, it has not been
      // applied yet: show a clean page, but refuse to save over it (see push).
      // An empty leftover is replaced, keeping the keys other dashboards own.
      if(journalHasContent(parsed)) J_STALE = parsed.date || "an earlier day";
      J = emptyJournal(BRIEF.date);
      Object.keys(parsed).forEach(function(k){ if(OWN_KEYS.indexOf(k) < 0 || k === "days") J[k] = parsed[k]; });
    }
  }catch(e){
    if(String(e.message).indexOf("404") === 0){ J = emptyJournal(BRIEF.date); J_SHA = null; J_STALE = null; }
    else throw e;
  }
}
// the date of the brief as it is on the server right now
async function serverBriefDate(){
  const f = await api("/repos/"+REPO+"/contents/"+M.briefPath+"?ref=HEAD&t="+Date.now());
  return JSON.parse(b64utf8(f.content)).date;
}
async function loadBrief(){
  if(!TOKEN || !REPO){ view="setup"; render(); return; }
  view="loading"; render();
  try{
    const f = await api("/repos/"+REPO+"/contents/"+M.briefPath+"?ref=HEAD&t="+Date.now());
    BRIEF = cleanBrief(JSON.parse(b64utf8(f.content)));
    BRIEF.items    = BRIEF.items    || [];
    BRIEF.key_tasks = Array.isArray(BRIEF.key_tasks) ? BRIEF.key_tasks : [];
    BRIEF.calendar = BRIEF.calendar || [];
    BRIEF.meta     = BRIEF.meta     || {};
    BRIEF.meta.warnings = BRIEF.meta.warnings || [];
    await fetchJournal();
    loadLocal();
    findOrphans();
    loadStars();
    loadSnooze();
    loadColl();
    loadWdism();
    lastLoad = new Date();
    offline = false;
    view="ready";
    saveCache();
  }catch(e){
    // A network-level failure (no signal) falls back to the last cached
    // brief+journal instead of a hard error. An auth/404/rate-limit error
    // (not e.offline) still surfaces as before — that's a real problem to fix,
    // not something offline mode should paper over.
    if(e.offline && loadCache()){
      loadLocal();
      findOrphans();
      loadStars();
      loadSnooze();
      loadColl();
      loadWdism();
      offline = true;
      view="ready";
    }else{
      errMsg = e.message || String(e);
      view="error";
    }
  }
  render();
  // Coming back online with a queue still pending (e.g. a previous auto-sync
  // attempt failed mid-way) — try to flush it quietly.
  if(view==="ready" && !offline && localCount() && !saving) push(true);
}

// ── push local edits into the journal ────────────────────────────────────────
function mergeLocalInto(j){
  Object.keys(S.ch).forEach(function(key){
    const src = S.ch[key];
    const dst = Object.assign({}, j.changes[key] || {});
    FIELDS.forEach(function(f){
      if(!(f in src)) return;
      const v = src[f];
      if(v === false || v === null) delete dst[f];
      else dst[f] = v;
    });
    if(Object.keys(dst).length) j.changes[key] = dst; else delete j.changes[key];
  });
  j.created = j.created.filter(c => S.rm.indexOf(c.cid) === -1);
  S.nt.forEach(function(t){
    if(!j.created.some(c => c.cid === t.cid)) j.created.push(t);
  });
  j.braindump = (j.braindump || []).filter(b => S.bdrm.indexOf(b.id) === -1);
  S.bd.forEach(function(b){
    if(!j.braindump.some(x => x.id === b.id)) j.braindump.push(b);
  });
  j.braindump.sort((a,b) => String(a.ts).localeCompare(String(b.ts)));
  j.inbox = j.inbox || {};
  Object.keys(S.ib).forEach(function(id){
    const l = S.ib[id];
    if(l === null) delete j.inbox[id]; else j.inbox[id] = l;
  });
  if(S.td && S.td.date === TODAY){
    const t = normToday(S.td);
    if(!j.days || typeof j.days !== "object" || Array.isArray(j.days)) j.days = {};
    j.days[TODAY] = {key:t.key, stars:t.stars};
  }
  // a journal started today under an older brief keeps its own (later) date
  j.date = (j.date && j.date > BRIEF.date) ? j.date : BRIEF.date;
  j.updated = new Date().toISOString();
  return j;
}

// ── edits left behind under an earlier brief ─────────────────────────────────
// Unsaved edits are stored under the brief's date. When a newer brief loads they
// would never be shown or pushed again, so they are found here and offered back.
function findOrphans(){
  ORPHANS = [];
  const pre = K("local:"), cur = localKey();
  const keys = [];
  try{ for(let i=0;i<localStorage.length;i++) keys.push(localStorage.key(i)); }catch(e){}
  keys.forEach(function(k){
    if(!k || k.indexOf(pre) !== 0 || k === cur) return;
    let o; try{ o = JSON.parse(ls(k)) || {}; }catch(e){ return; }
    const n = Object.keys(o.ch||{}).reduce(function(a,x){ return a + Object.keys(o.ch[x]||{}).length; }, 0)
            + (o.nt||[]).length + (o.bd||[]).length + Object.keys(o.ib||{}).length;
    if(n) ORPHANS.push({key:k, date:k.slice(pre.length), n:n, data:o});
  });
  ORPHANS.sort(function(a,b){ return String(a.date).localeCompare(String(b.date)); });
}
// One line per old edit, so nothing is added without being seen first.
function orphanLines(o){
  const d = o.data || {}, out = [];
  const title = function(n){
    const it = ((BRIEF && BRIEF.items) || []).find(function(x){ return String(x.number) === String(n); });
    return "#" + (parseInt(n,10)||0) + (it ? " " + String(it.title||"") : "");
  };
  const cutTxt = function(t){ t = String(t == null ? "" : t); return t.length > 80 ? t.slice(0,80) + "\u2026" : t; };
  Object.keys(d.ch||{}).forEach(function(n){
    const c = d.ch[n] || {}, parts = [];
    if("done" in c) parts.push(c.done ? "mark as done" : "undo done");
    if("log" in c && c.log) parts.push("log: " + cutTxt(c.log));
    if("reminder" in c) parts.push(c.reminder ? "reminder " + c.reminder : "clear reminder");
    if("deadline" in c) parts.push(c.deadline ? "deadline " + c.deadline : "clear deadline");
    const tk = Object.keys(c.tasks||{});
    if(tk.length) parts.push("tick or untick " + tk.length + " subtask" + (tk.length===1?"":"s") + ": " + cutTxt(tk.join(", ")));
    if(parts.length) out.push(title(n) + " \u2014 " + parts.join("; "));
  });
  (d.nt||[]).forEach(function(t){ out.push("New item: " + cutTxt(t && t.title)); });
  (d.bd||[]).forEach(function(b){ out.push("Note: " + cutTxt(b && b.text)); });
  const nib = Object.keys(d.ib||{}).length;
  if(nib) out.push(nib + " inbox decision" + (nib===1?"":"s") + " (kept only for items still in today\u2019s inbox)");
  return out;
}
// Old edits are added only for the one date whose button was pressed.
function adoptOrphans(date){
  const ids = inboxItems().map(function(x){ return x.id; });
  const take = ORPHANS.filter(function(o){ return o.date === String(date); });
  if(!take.length) return;
  take.forEach(function(o){
    const d = o.data;
    // an edit made today on the same field wins over the older one
    Object.keys(d.ch||{}).forEach(function(k){ S.ch[k] = Object.assign({}, d.ch[k], S.ch[k]||{}); });
    (d.nt||[]).forEach(function(t){ if(!S.nt.some(function(x){ return x.cid===t.cid; })) S.nt.push(t); });
    (d.bd||[]).forEach(function(b){ if(!S.bd.some(function(x){ return x.id===b.id; })) S.bd.push(b); });
    // inbox decisions only make sense for items the current brief still lists
    Object.keys(d.ib||{}).forEach(function(id){ if(ids.indexOf(id) >= 0 && !(id in S.ib)) S.ib[id] = d.ib[id]; });
  });
  saveLocal();                               // stored under today's key before the old keys go
  take.forEach(function(o){ lsDel(o.key); });
  ORPHANS = ORPHANS.filter(function(o){ return take.indexOf(o) < 0; });
  render();                                  // they now count as unsaved edits; Save sends them
}
function dropOrphans(date){
  const take = ORPHANS.filter(function(o){ return o.date === String(date); });
  if(!take.length) return;
  if(!confirm("Discard the old edits from "+date+"? This cannot be undone.")) return;
  take.forEach(function(o){ lsDel(o.key); });
  ORPHANS = ORPHANS.filter(function(o){ return take.indexOf(o) < 0; });
  render();
}

async function push(auto){
  // auto=true is a quiet background sync attempt (reconnect, tab refocus,
  // periodic retry) — same write path, but no modal, and a failure (still
  // offline, or something else) just leaves the queue intact for next time
  // rather than surfacing an error the user didn't ask to see.
  if(saving) return;
  if(!localCount()){ return; }
  saving = true; saveRes = null;
  if(!auto){ openModal(); renderModal(); }
  try{
    // A newer brief may have been built since this page loaded. Never save under
    // the old one: reload instead. The edits stay on the device under the old date
    // and are offered back on the reloaded page (findOrphans).
    if((await serverBriefDate()) !== BRIEF.date){
      saving = false;
      if(!auto) closeModal();
      await loadBrief();
      return;
    }
    // re-read first, so concurrent edits from another device aren't clobbered
    await fetchJournal();
    if(J_STALE) throw new Error("The journal still holds entries from "+J_STALE+" that have not been applied. Nothing was written. Run end of day in chat first.");
    const merged = mergeLocalInto(J);
    const body = {
      message: M.id + ": journal " + BRIEF.date,
      content: utf8b64(JSON.stringify(merged, null, 2) + "\n")
    };
    if(J_SHA) body.sha = J_SHA;
    const res = await api("/repos/"+REPO+"/contents/"+M.changesPath, "PUT", body);
    J_SHA = res.content.sha;
    J = merged;
    S = {ch:{},nt:[],rm:[],bd:[],bdrm:[],ib:{}};
    saveLocal();
    offline = false;
    saveCache();
    saveRes = {ok:true, queued:queuedCount()};
  }catch(e){
    saveRes = {ok:false, error: e.message || String(e)};
  }
  saving = false;
  if(!auto || (saveRes && saveRes.ok)) renderModal();
  render();
}

// ── new items ────────────────────────────────────────────────────────────────
function cid(){ return "c-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2,7); }
function addTask(){
  const el = document.getElementById("nt-t");
  const title = el ? el.value.trim() : "";
  if(!title){ document.getElementById("nt-err").textContent = "Title is required."; return; }
  S.nt.push({
    cid:      cid(),
    title:    title,
    topic:    document.getElementById("nt-tp").value,
    due:      document.getElementById("nt-d").value || null,
    deadline: document.getElementById("nt-dl").value || null,
    note:     document.getElementById("nt-n").value.trim() || null
  });
  showNF = false; saveLocal(); render();
}
function dismissInbox(id){
  const cur = effIb(id);
  S.ib[id] = (cur && cur.status === "dismissed") ? null
           : {status:"dismissed", ts:new Date().toISOString()};
  saveLocal(); render();
}
function undoInbox(id){ S.ib[id] = null; saveLocal(); render(); }
function toggleIB(id){
  const cur = panels["ib-"+id] || {};
  panels["ib-"+id] = {open: !cur.open};
  render();
}
function convertInbox(id){
  const t = document.getElementById("ib-t-"+id);
  const title = t ? t.value.trim() : "";
  if(!title){ document.getElementById("ib-err-"+id).textContent = "Title is required."; return; }
  S.nt.push({
    cid:   "c-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2,7),
    title: title,
    topic: document.getElementById("ib-tp-"+id).value,
    due:   document.getElementById("ib-d-"+id).value || null,
    note:  document.getElementById("ib-n-"+id).value.trim() || null,
    from:  "inbox:" + id
  });
  S.ib[id] = {status:"task", ts:new Date().toISOString()};
  panels["ib-"+id] = {};
  saveLocal(); render();
}
function toggleBD(){ showBD = !showBD; render(); }
function addBraindump(){
  if(_micActive){ if(_mic){try{_mic.stop();}catch(e){}} _micActive=false; _mic=null; }
  const ta = document.getElementById("bd-t");
  const text = ta ? ta.value.trim() : "";
  if(!text){ document.getElementById("bd-err").textContent = "Nothing to add."; return; }
  const kindEl = document.getElementById("bd-k");
  S.bd.push({
    id:   "b-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2,7),
    ts:   new Date().toISOString(),
    kind: kindEl ? kindEl.value : "note",
    text: text
  });
  showBD = false; _micFinal = ""; saveLocal(); render();
}
function rmBraindump(id){
  const i = S.bd.findIndex(b => b.id === id);
  if(i >= 0){ S.bd.splice(i,1); }
  else if(S.bdrm.indexOf(id) === -1){ S.bdrm.push(id); }
  saveLocal(); render();
}
function toggleBDExpand(id){ bdPanels[id]={...bdPanels[id]||{},expanded:!((bdPanels[id]||{}).expanded)}; render(); }
function updateMicBtn(){
  var btn = document.querySelector(".btn-mic");
  if(btn){
    if(_micActive){ btn.classList.add("mic-on"); btn.title="Stop recording"; btn.textContent="\u23f9"; }
    else{ btn.classList.remove("mic-on"); btn.title="Voice input"; btn.textContent="\uD83C\uDF99"; }
  }
  var lang = document.querySelector(".btn-mic-lang");
  if(lang) lang.textContent = _micLang==="es-ES"?"ES":"EN";
}
function toggleMic(){
  var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if(!SR){
    var err = document.getElementById("bd-err");
    if(err) err.textContent = "Needs Chrome or Edge.";
    return;
  }
  if(_micActive){
    if(_mic){try{_mic.stop();}catch(e){}}
    _micActive = false; _mic = null;
    updateMicBtn();
    var il = document.getElementById("bd-interim");
    if(il){ il.textContent=""; il.style.display="none"; }
    return;
  }
  // Snapshot current textarea as base — preserves typed text and prior sessions
  var ta0 = document.getElementById("bd-t");
  _micBase = ta0 ? ta0.value : "";
  _micFinal = "";
  _micActive = true;
  updateMicBtn();
  _mic = new SR();
  _mic.continuous = true;
  _mic.interimResults = true;
  _mic.lang = _micLang;
  _mic.onresult = function(e){
    var fin = "", itr = "";
    for(var i = e.resultIndex; i < e.results.length; i++){
      var t = e.results[i][0].transcript;
      if(e.results[i].isFinal){ fin += t; } else { itr += t; }
    }
    if(fin){ _micFinal += (_micFinal && !_micFinal.match(/\s$/) ? " " : "") + fin; }
    var ta = document.getElementById("bd-t");
    var sep = _micBase && !_micBase.match(/\s$/) ? " " : "";
    if(ta) ta.value = _micBase + sep + _micFinal + (itr ? " "+itr : "");
    var il = document.getElementById("bd-interim");
    if(il){ il.textContent = itr; il.style.display = itr ? "" : "none"; }
  };
  _mic.onerror = function(e){
    if(e.error === "aborted" || e.error === "no-speech") return;
    _micActive = false; _mic = null;
    updateMicBtn();
    var er = document.getElementById("bd-err"); if(er) er.textContent = "Mic: "+e.error;
  };
  _mic.onend = function(){
    if(_micActive && _mic){ try{ _mic.start(); }catch(ex){ _micActive=false; _mic=null; updateMicBtn(); } }
  };
  try{ _mic.start(); }catch(ex){
    _micActive=false; _mic=null; updateMicBtn();
    var er = document.getElementById("bd-err"); if(er) er.textContent = "Could not start mic.";
  }
}
function toggleMicLang(){
  if(_micActive) return;
  _micLang = _micLang==="es-ES" ? "en-GB" : "es-ES";
  render();
}

function toggleBDEdit(id){
  const cur = bdPanels[id] || {};
  bdPanels[id] = {editing: !cur.editing};
  render();
}
function saveBDEdit(id){
  const el = document.getElementById("bdet-" + id);
  const v = el ? el.value.trim() : "";
  if(v){
    const i = S.bd.findIndex(b => b.id === id);
    if(i >= 0){ S.bd[i].text = v; }
    else {
      const q = J ? J.braindump.find(b => b.id === id) : null;
      if(q){ const copy = Object.assign({}, q, {text: v}); if(S.bdrm.indexOf(id)===-1) S.bdrm.push(id); S.bd.push(copy); }
    }
    saveLocal();
  }
  bdPanels[id] = {}; render();
}
function rmTask(c){
  const i = S.nt.findIndex(t => t.cid === c);
  if(i >= 0){ S.nt.splice(i,1); }
  else if(S.rm.indexOf(c) === -1){ S.rm.push(c); }   // queued item — mark for removal
  saveLocal(); render();
}

// ── new-task panels ──────────────────────────────────────────────────────────
function ensureNtLocal(cid_val, mutate){
  const i = S.nt.findIndex(t => t.cid === cid_val);
  if(i >= 0){ mutate(S.nt[i]); return; }
  const q = J ? J.created.find(c => c.cid === cid_val) : null;
  if(q){ const copy = Object.assign({}, q); mutate(copy); if(S.rm.indexOf(cid_val)===-1) S.rm.push(cid_val); S.nt.push(copy); }
}
function toggleNtP(cid_val, w){
  const key = "nt-" + cid_val;
  const cur = panels[key] || {};
  panels[key] = {log:false, date:false};
  panels[key][w] = !cur[w];
  render();
}
function saveNtLog(cid_val){
  const el = document.getElementById("nlt-" + cid_val);
  const v = el ? el.value.trim() : "";
  if(v) ensureNtLocal(cid_val, function(t){ t.log = v; });
  panels["nt-" + cid_val] = {};
  saveLocal(); render();
}
function saveNtDate(cid_val){
  const rv = (document.getElementById("ndt-" + cid_val)||{value:""}).value;
  const dv = (document.getElementById("ndl-" + cid_val)||{value:""}).value;
  ensureNtLocal(cid_val, function(t){ t.due = rv || null; t.deadline = dv || null; });
  panels["nt-" + cid_val] = {};
  saveLocal(); render();
}
function toggleStarNt(cid_val){
  if(STAR[cid_val]) delete STAR[cid_val]; else STAR[cid_val] = true;
  lsSet(starKey(), JSON.stringify(STAR));
  render();
}
function toggleNtDone(cid_val){
  ensureNtLocal(cid_val, function(t){ t.done = !t.done; });
  saveLocal(); render();
}

// ── panels ───────────────────────────────────────────────────────────────────
function toggleP(n,w){
  const cur = panels[n]||{};
  panels[n]={log:false,date:false}; panels[n][w]=!cur[w];
  render();
}
function saveLog(n){
  const v=document.getElementById("lt-"+n).value.trim();
  panels[n]={};
  setCh(n,{log: v || false});
}
function saveDate(n){
  const rv=document.getElementById("dt-"+n).value;
  const dv=document.getElementById("dl-"+n).value;
  panels[n]={};
  const item = ((BRIEF && BRIEF.items) || []).find(function(i){ return i.number===n; }) || {};
  // an emptied field clears the issue's date if it had one, else just drops the queued change
  setCh(n,{reminder: rv || ((item.reminder||item.due) ? "" : false), deadline: dv || (item.deadline ? "" : false)});
}

// ── config ───────────────────────────────────────────────────────────────────
function saveConfig(){
  const rp = document.getElementById("rp").value.trim()
    .replace(/^https?:\/\/github\.com\//,"").replace(/\.git$/,"").replace(/\/+$/,"");
  const tk = document.getElementById("tk").value.trim();
  const e  = document.getElementById("tk-err");
  if(!/^[\w.-]+\/[\w.-]+$/.test(rp)){ e.textContent = "Repo format: owner/name"; return; }
  if(!tk){ e.textContent = "Paste the token."; return; }
  REPO = rp; TOKEN = tk;
  lsSet(K("repo"),rp); lsSet(K("pat"),tk);
  loadBrief();
}
function resetConfig(){
  if(!confirm("Clear the saved repo and token for \u201c"+M.id+"\u201d on this device?")) return;
  REPO=""; TOKEN=""; lsDel(K("repo")); lsDel(K("pat"));
  view="setup"; render();
}

// ── modal ────────────────────────────────────────────────────────────────────
function openModal(){ document.getElementById("overlay").classList.add("open"); }
function closeModal(){
  if(saving) return;
  document.getElementById("overlay").classList.remove("open");
  saveRes = null; if(BRIEF) render();
}
function renderModal(){
  const m = document.getElementById("modal");
  if(saving){
    m.innerHTML = "<h2>Saving\u2026</h2><p>Writing your changes to the journal.</p>"
      + "<div class='load'><span class='spin'>"+IC.load+"</span></div>";
    return;
  }
  if(!saveRes){ m.innerHTML=""; return; }
  if(saveRes.ok){
    m.innerHTML = "<h2>"+IC.ok+" Saved</h2>"
      + "<p>"+saveRes.queued+" change"+(saveRes.queued===1?"":"s")+" now queued in the journal. "
      + "Nothing has been written to the issues yet \u2014 Claude applies the journal at end of day.</p>"
      + "<div class='mbtns'><button class='btn btn-p' onclick='DashCore.closeModal()'>Close</button></div>";
  } else {
    m.innerHTML = "<h2>"+IC.bad+" Couldn't save</h2><div class='ebox'>"+esc(saveRes.error)+"</div>"
      + "<p>Your edits are still held on this device, so nothing is lost. Try again, or reload first if someone else edited from another device.</p>"
      + "<div class='mbtns'><button class='btn' onclick='DashCore.closeModal()'>Close</button>"
      + "<button class='btn btn-p' onclick='DashCore.push()'>Retry</button></div>";
  }
}

// ── render ───────────────────────────────────────────────────────────────────
function card(item){
  const n=item.number, c=eff(n), l=lch(n), p=panels[n]||{};
  const dd="reminder" in c ? c.reminder : (item.reminder||item.due), dcs=dc(dd), done=!!c.done;
  const ddl="deadline" in c ? c.deadline : item.deadline;
  const isTask=item.type==="task", isPerson=item.type==="person", isThread=item.type==="thread";
  const dlabel = isPerson ? M.dateField.person : M.dateField.default;
  // is any part of this card's state still only on this device?
  const unsaved = FIELDS.some(function(f){
    if(!(f in l)) return false;
    const v=l[f], j=jch(n);
    return (v===false||v===null) ? (f in j) : (j[f] !== v);
  });
  const star = isStarred(n);
  const snz  = isSnoozed(n);
  const subHtml = (function(){
    const pendingSubs = effCreated().filter(function(t){ return t.parent === "#"+n; });
    const fromBrief = (BRIEF && BRIEF.items ? BRIEF.items : [])
      .filter(function(x){ return x.parent === n; })
      .map(function(x){ return {number:x.number, title:x.title, due:x.reminder, deadline:x.deadline, url:x.url}; });
    const confirmed = (item.subtasks || []).concat(fromBrief.filter(function(fb){
      return !(item.subtasks||[]).some(function(s){ return s.number === fb.number; });
    }));
    const bodyTasks = item.tasks || [];
    const hasSubs = confirmed.length > 0 || pendingSubs.length > 0 || bodyTasks.length > 0;
    const showForm = !!subForms[n];
    if(!hasSubs && !showForm)
      return "<button class='sub-trigger' onclick='DashCore.toggleSubForm("+n+")'>" + IC.plus + " subtask</button>";
    const subId = "sub-"+n;
    const subCol = isSubCollapsed(n);
    const total = confirmed.length + pendingSubs.length + bodyTasks.length;
    const taskEff = eff(n).tasks || {};
    const bodyDone = bodyTasks.filter(function(t){ return (t.text in taskEff) ? taskEff[t.text] : t.done; }).length;
    const doneCnt = confirmed.filter(function(s){ return eff(s.number).done; }).length + bodyDone;
    let h2 = "<div class='sub-hdr'>";
    if(hasSubs){
      h2 += "<span class='sub-label' onclick='DashCore.toggleSection(\""+subId+"\")'>";
      h2 += total+" subtask"+(total!==1?"s":"")+(doneCnt?" \u00b7 "+doneCnt+" done":"")+"</span>";
    } else { h2 += "<span class='sub-label'>Add subtask</span>"; }
    h2 += "<div class='sec-r'>"
      + "<button class='sec-add' onclick='event.stopPropagation();DashCore.toggleSubForm("+n+")'>" + IC.plus + " subtask</button>"
      + (hasSubs ? "<span onclick='event.stopPropagation();DashCore.toggleSection(\""+subId+"\")'  style='display:flex;align-items:center;cursor:pointer'>"+(subCol?IC.chevRight:IC.chevDown)+"</span>" : "")
      + "</div></div>";
    if(showForm){
      h2 += "<div class='sub-form'>"
        + "<input id='sf-"+n+"' type='text' placeholder='Subtask title\u2026' onkeydown='if(event.key===\"Enter\")DashCore.addSubtask("+n+")'>" 
        + "<div class='sf-btns'><button class='btn btn-p' onclick='DashCore.addSubtask("+n+")'>Add</button>"
        + "<button class='btn' onclick='DashCore.toggleSubForm("+n+")'>Cancel</button></div></div>";
    }
    if(hasSubs && !subCol){
      h2 += "<div class='sub-list'>";
      confirmed.filter(function(s){ return !eff(s.number).done; }).forEach(function(s){
        const sc=eff(s.number), sdone=!!sc.done, sdd="reminder" in sc ? sc.reminder : s.due, sdcs=dc(sdd);
        h2 += "<div class='sub-item"+(sdone?" done":"")+"'>"
          + "<button class='act"+(sdone?" on-green":"")+" ' onclick='event.stopPropagation();DashCore.setCh("+s.number+",{done:"+(!sdone)+"})'  title='"+(sdone?"Undo":"Done")+"'>" + IC.check + "</button>"
          + "<span class='sub-title"+(sdone?" struck":"")+"'>" + esc(s.title) + "</span>"
          + (sdd ? "<span class='chip "+sdcs+"'>" + fd(sdd) + "</span>" : "")
          + (safeUrl(s.url) ? "<a class='act' href='" + esc(safeUrl(s.url)) + "' target='_blank' rel='noopener' title='GitHub'>" + IC.ext + "</a>" : "")
          + "</div>";
      });
      bodyTasks.filter(function(t){
        const tEff = eff(n).tasks || {};
        const isDone = (t.text in tEff) ? tEff[t.text] : t.done;
        return !isDone;
      }).forEach(function(t){
        h2 += "<div class='sub-item'>"
          + "<button class='act' onclick='event.stopPropagation();DashCore.toggleTask("+n+","+jsa(t.text)+")' title='Done'>"+IC.check+"</button>"
          + "<span class='sub-title'>"+esc(t.text)+"</span>"
          + "</div>";
      });
      pendingSubs.filter(function(t){ return !t.done; }).forEach(function(t){
        h2 += "<div class='sub-item isnew'>"
          + "<button class='act' onclick='event.stopPropagation();DashCore.toggleNtDone("+jsa(t.cid)+")' title='Done'>" + IC.check + "</button>"
          + "<span class='sub-title'>" + esc(t.title) + "</span>"
          + "<span class='chip new'>new</span>"
          + "<button class='act rm' onclick='event.stopPropagation();DashCore.rmTask("+jsa(t.cid)+")'  title='Remove'>" + IC.x + "</button>"
          + "</div>";
      });
      h2 += "</div>";
    }
    return h2;
  })();
  return "<div id='card-"+n+"' class='card "+dcs+(done?" done":"")+(star?" starred":"")+"'>"
    + "<div class='card-row'><span class='card-title"+(done?" struck":"")+"'>"+(REPO?"<a class='card-num' href='https://github.com/"+esc(REPO)+"/issues/"+n+"' target='_blank' rel='noopener'>#"+n+"</a>":"<span class='card-num'>#"+n+"</span>")+esc(item.title)+"</span><div class='acts'>"
    + "<button class='act"+(star?" on-star":"")+"' onclick='DashCore.toggleStar("+n+")' title='"+(star?"Unstar":"Star \u2014 mark as important or active")+"'>"+(star?IC.starOn:IC.star)+"</button>"
    + "<button class='act"+(snz?" on-snz":"")+"' onclick='DashCore.toggleSnooze("+n+")' title='"+(snz?"Un-snooze \u2014 bring back to list":"Snooze \u2014 hide for the rest of today")+"'>"+(snz?IC.moonOn:IC.moon)+"</button>"
    + ((isTask||isThread||isPerson)?"<button class='act"+(done?" on-green":"")+"' onclick='DashCore.setCh("+n+",{done:"+(!done)+"})' title='"+(done?(isTask?"Undo":"Reopen"):(isTask?"Done":"Close"))+"'>"+IC.check+"</button>":"")
    + "<button class='act"+(p.log?" on":"")+(c.log&&!p.log?" on-green":"")+"' onclick='DashCore.toggleP("+n+",\"log\")' title='Log a note'>"+IC.msg+"</button>"
    + "<button class='act"+(p.date?" on":"")+"' onclick='DashCore.toggleP("+n+",\"date\")' title='"+dlabel+"'>"+IC.cal+"</button>"
    + (safeUrl(item.url)?"<a class='act' href='"+esc(safeUrl(item.url))+"' target='_blank' rel='noopener' title='GitHub'>"+IC.ext+"</a>":"")
    + "</div></div><div class='card-meta'>"+ttag(item.topic)
    + (item.line ? "<span class='tag tag-line'>"+esc(item.line)+"</span>" : "")
    + (item.priority ? "<span class='tag tag-pri "+esc(String(item.priority).toLowerCase())+"'>"+esc(item.priority)+"</span>" : "")
    + (dd?"<span class='chip "+dcs+"'>"+(dcs==="overdue"?"overdue · ":"")+fd(dd)+(c.reminder?" \u2713":"")+"</span>":"")
    + (ddl?"<span class='chip dl "+dc(ddl)+"'>deadline "+fd(ddl)+(c.deadline?" \u2713":"")+"</span>":"")
    + (c.reminder===""?"<span class='chip'>no reminder \u2713</span>":"")
    + (c.deadline===""?"<span class='chip'>no deadline \u2713</span>":"")
    + (c.log?"<span class='chip logged'>"+IC.msg+" note</span>":"")
    + (unsaved?"<span class='chip unsaved'>unsaved</span>":(Object.keys(c).length?"<span class='chip queued'>queued</span>":""))
    + "</div>"
    + (item.note?"<div class='cnote'>"+esc(item.note)+"</div>":"")
    + subHtml
    + (p.log?"<div class='panel'><textarea id='lt-"+n+"' placeholder='Note\u2026'>"+esc(c.log||"")+"</textarea>"
       + "<div class='pbtns'><button class='btn' onclick='DashCore.toggleP("+n+",\"log\")'>Cancel</button>"
       + "<button class='btn btn-p' onclick='DashCore.saveLog("+n+")'>Save</button></div></div>":"")
    + (p.date?"<div class='panel'><div class='grid' style='display:grid;grid-template-columns:1fr 1fr;gap:8px'>"
       + "<div class='field'><label>Reminder</label><input type='date' id='dt-"+n+"' value='"+esc(dd||"")+"'></div>"
       + "<div class='field'><label>Deadline</label><input type='date' id='dl-"+n+"' value='"+esc(ddl||"")+"'></div></div>"
       + "<div class='pbtns'><button class='btn' onclick='DashCore.toggleP("+n+",\"date\")'>Cancel</button>"
       + "<button class='btn btn-p' onclick='DashCore.saveDate("+n+")'>Set</button></div></div>":"")
    + "</div>";
}

// ── KEY TASKS banner ─────────────────────────────────────────────────────────
// Self-contained entries from BRIEF.key_tasks[] (see docs/brief-schema.md).
// Every field is optional except number/title — guard at the point of use.
function daysBetween(a, b){
  try{
    const p = String(a).split("-").map(Number), q = String(b).split("-").map(Number);
    if(p.length<3 || q.length<3 || p.some(isNaN) || q.some(isNaN)) return null;
    return Math.round((Date.UTC(q[0],q[1]-1,q[2]) - Date.UTC(p[0],p[1]-1,p[2])) / 86400000);
  }catch(e){ return null; }
}
function keyChip(label, d, cls){
  if(d===null) return "";
  const txt = d<0 ? label+" "+(-d)+"d ago" : d===0 ? label+" today" : label+" in "+d+"d";
  return "<span class='keyb-chip "+(cls||"")+(d<0?" over":d<=3?" soon":"")+"'>"+txt+"</span>";
}
function keyRows(){
  const kt = (BRIEF && Array.isArray(BRIEF.key_tasks)) ? BRIEF.key_tasks : [];
  const REF = (BRIEF && BRIEF.date && BRIEF.date > TODAY) ? BRIEF.date : TODAY;
  return kt.filter(function(k){
    if(!k || !k.title) return false;
    if(k.from  && daysBetween(REF, k.from)  > 0) return false;
    if(k.until && daysBetween(REF, k.until) < 0) return false;
    return true;
  });
}
// TODAY: pick the key task with one tap, then the starred cards in the order starred.
// Choices are the brief's key tasks whose range contains today. Nothing is chosen
// until it is tapped.
function todayBlock(){
  const t = effToday();
  const choices = keyRows().filter(function(k){ return (parseInt(k.number,10)||0) > 0; })
    .map(function(k){ return {number:k.number, title:String(k.title)}; });
  // on a day with no key task in range, the starred cards are the choices
  const fromStars = !choices.length;
  if(fromStars) t.stars.forEach(function(n){
    const it = (BRIEF.items||[]).find(function(x){ return x.number === n; });
    if(it) choices.push({number:n, title:String(it.title||("#"+n))});
  });
  // a pick made earlier stays visible even if the brief has changed since
  if(t.key && !choices.some(function(c){ return c.number === t.key.number; }))
    choices.unshift({number:t.key.number, title:t.key.title || ("#"+t.key.number)});
  if(!choices.length && !t.stars.length && !(BRIEF.items||[]).length) return "";
  let h = "<div class='tdy'><div class='tdy-hdr'>TODAY</div>";
  if(choices.length){
    h += "<div class='tdy-keys'><span class='tdy-l'>Key task</span>";
    choices.forEach(function(c){
      const on = !!(t.key && t.key.number === c.number);
      h += "<button class='tdy-key"+(on?" on":"")+"' onclick='DashCore.pickKey("+(parseInt(c.number,10)||0)+","+jsa(c.title)+")' title='"
         + (on?"Today\u2019s key task \u2014 tap to clear":"Make this today\u2019s key task")+"'>"
         + esc(c.title)+"</button>";
    });
    if(!t.key) h += "<span class='tdy-hint'>tap one to pick</span>";
    h += "</div>";
  }
  if(t.stars.length){
    t.stars.forEach(function(n, i){
      const it = (BRIEF.items||[]).find(function(x){ return x.number === n; });
      const c = eff(n), done = !!c.done;
      const dd = it ? (("reminder" in c) ? c.reminder : (it.reminder||it.due)) : "";
      h += "<div class='tdy-row"+(done?" done":"")+"'><span class='tdy-n'>"+(i+1)+"</span>"
         + (it ? "<a class='tdy-t' href='#card-"+n+"'>"+esc(it.title)+"</a>"
               : "<span class='tdy-t'>#"+n+" <span class='tdy-sub'>not in this brief</span></span>")
         + (dd ? "<span class='keyb-chip"+(dc(dd)==="overdue"?" over":"")+"'>"+fd(dd)+"</span>" : "")
         + "<button class='act on-star' onclick='DashCore.toggleStar("+n+")' title='Remove from today'>"+IC.starOn+"</button></div>";
    });
  } else {
    h += "<div class='tdy-hint'>Star a card to add it to today\u2019s list"+(fromStars?", then pick the key task from it":"")+".</div>";
  }
  return h + "</div>";
}
function keyBanner(){
  const kt = (BRIEF && Array.isArray(BRIEF.key_tasks)) ? BRIEF.key_tasks : [];
  // Reference day = the brief's date when it is later than today (e.g. tomorrow's\n  // brief opened the evening before), else today. Never earlier than today, so a\n  // stale brief can't resurrect yesterday's ranges.
  const REF = (BRIEF && BRIEF.date && BRIEF.date > TODAY) ? BRIEF.date : TODAY;
  // Only tasks whose focus range contains REF are shown. Recomputed here
  // against REF (not trusted from the brief) so a banner cached overnight
  // never shows yesterday's range. Blank from/until = open-ended on that side.
  const rows = kt.filter(function(k){
    if(!k || !k.title) return false;
    if(k.from  && daysBetween(REF, k.from)  > 0) return false;   // not started
    if(k.until && daysBetween(REF, k.until) < 0) return false;   // ended
    return true;
  });
  if(!rows.length) return "";
  rows.sort(function(a,b){ return String(a.until||"9999").localeCompare(String(b.until||"9999")); });
  let h = "<div class='keyb'><div class='keyb-hdr'>\u2605 KEY TASKS</div>";
  rows.forEach(function(k){
    const done = !!(eff(k.number) || {}).done;
    h += "<div class='keyb-row"+(done?" done":"")+"'>"
      + "<div class='keyb-main'><span class='keyb-title'>"+esc(k.title)+"</span>"
      + (k.focus ? "<span class='keyb-focus'>"+esc(k.focus)+"</span>" : "")
      + (k.note ? "<span class='keyb-note'>"+esc(k.note)+"</span>" : "")
      + "</div><div class='keyb-chips'>"
      + keyChip("focus ends", k.until ? daysBetween(REF, k.until) : null)
      + keyChip("due", k.deadline ? daysBetween(REF, k.deadline) : null, "dl")
      + "</div></div>";
  });
  return h + "</div>";
}

function render(){
  const app = document.getElementById("app");

  if(view==="setup"){
    app.innerHTML = "<div class='center'>"
      + "<a class='back' href='../'>"+IC.back+" dashboards</a>"
      + "<h2>"+esc(M.title)+"<span class='hdr-id'>"+esc(M.id)+"</span></h2>"
      + "<p>Enter the data repository and a token with access to it. Both are stored only on this device, for this dashboard.</p>"
      + "<div class='steps'><ol>"
      + "<li>Create a token at <a href='https://github.com/settings/personal-access-tokens/new' target='_blank' rel='noopener'>Settings \u2192 Developer settings \u2192 Fine-grained tokens</a></li>"
      + "<li><b>Repository access</b> \u2192 Only select repositories \u2192 the data repo</li>"
      + "<li><b>Permissions</b> \u2192 Contents: <code>Read and write</code></li>"
      + "</ol></div>"
      + "<div class='pfield' style='margin-bottom:8px'><label>Data repository</label>"
      + "<input id='rp' type='text' placeholder='owner/repo' autocomplete='off' spellcheck='false'></div>"
      + "<div class='pfield'><label>Token</label>"
      + "<input id='tk' type='password' placeholder='github_pat_\u2026' autocomplete='off' spellcheck='false'></div>"
      + "<p class='err' id='tk-err'></p>"
      + "<div class='pbtns' style='margin-top:10px'><button class='btn btn-p' onclick='DashCore.saveConfig()'>Save and continue</button></div>"
      + "<p class='muted'>This dashboard never writes to your issues \u2014 it only appends to a change journal that Claude applies later. Requests go only to api.github.com.</p></div>";
    ["rp","tk"].forEach(function(id){
      document.getElementById(id).addEventListener("keydown",function(e){ if(e.key==="Enter") saveConfig(); });
    });
    document.getElementById("rp").focus();
    return;
  }

  if(view==="loading"){
    app.innerHTML = "<div class='load'><span class='spin'>"+IC.load+"</span> Loading\u2026</div>";
    return;
  }

  if(view==="error"){
    app.innerHTML = "<div class='center'>"
      + "<a class='back' href='../'>"+IC.back+" dashboards</a>"
      + "<h2>Couldn't load</h2><div class='ebox'>"+esc(errMsg)+"</div>"
      + (errMsg.indexOf("404")===0 ? "<p>If the repo and token are correct, <code>"+esc(M.briefPath)+"</code> may not exist yet. Ask Claude to generate it.</p>" : "")
      + "<div class='pbtns'><button class='lnk' onclick='DashCore.resetConfig()'>Change repo/token</button>"
      + "<button class='btn btn-p' onclick='DashCore.loadBrief()'>Retry</button></div></div>";
    return;
  }

  const meta = BRIEF.meta, cal = BRIEF.calendar, items = BRIEF.items;
  const nLocal = localCount(), nQueued = queuedCount(), nSettled = settledCount();

  let h = "<div class='dhdr'><div class='dhdr-in'>"
     + "<a class='tbtn' href='../' title='All dashboards'>"+IC.back+"</a>"
     + "<h1 class='dhdr-title'>"+esc(M.title)+(M.id!==M.title?"<span class='hdr-id'>"+esc(M.id)+"</span>":"")+"</h1>"
     + "<span class='dhdr-date'>"+esc(new Date().toLocaleDateString("en-GB",{weekday:"short",day:"numeric",month:"short"}))+"</span>"
     + "<button class='tbtn' onclick='DashCore.loadBrief()' title='Reload'>"+IC.refresh+"</button>"
     + (nSettled ? "<button class='tbtn"+(hideSettled?" on":"")+"' onclick='DashCore.toggleHide()' title='"
         + (hideSettled ? "Show "+nSettled+" settled" : "Hide "+nSettled+" settled until applied")
         + "'>"+(hideSettled?IC.eyeOff:IC.eye)+"</button>" : "")
     + "<button class='tbtn' id='theme-btn' onclick='toggleTheme()' title='Theme: auto'>"
     + themeIcon(localStorage.getItem('dash:theme')||'auto') + "</button>"
     + "<button class='btn "+(nLocal?"btn-p pulse":"")+"' onclick='DashCore.push()' "+(nLocal?"":"disabled")+">"
     + IC.up + (nLocal?" Save ("+nLocal+")":" Save") + "</button>"
     + "</div></div>";
  h += "<div class='wrap'>";

  if(offline)
    h += "<div class='warn offline-warn'>"+IC.warn+"<span style='flex:1'>Offline — showing data cached at "
       + (cacheTs?hhmm(cacheTs):"an earlier load")
       + ". Any changes you make now are queued and will sync automatically once you're back online.</span></div>";
  if(BRIEF.date !== TODAY)
    h += "<div class='warn'>"+IC.warn+" This data is from "+fd(BRIEF.date)+". Ask Claude to refresh it.</div>";
  if(J_STALE)
    h += "<div class='warn'>"+IC.warn+"<span style='flex:1'>The journal still holds entries from "+esc(J_STALE)
       + " that have not been applied. Saving is paused so they are not overwritten: run end of day in chat first."
       + " Edits you make here are kept on this device.</span></div>";
  ORPHANS.forEach(function(o){
    h += "<div class='warn'>"+IC.warn+"<span style='flex:1'><b>Old edits from "+esc(o.date)+", never saved from this device.</b>"
       + " Nothing is sent unless you add them."
       + "<ul class='orph'>"+orphanLines(o).map(function(l){ return "<li>"+esc(l)+"</li>"; }).join("")+"</ul></span>"
       + "<button class='btn' onclick='DashCore.adoptOrphans("+jsa(o.date)+")'>Add these</button>"
       + "<button class='btn' onclick='DashCore.dropOrphans("+jsa(o.date)+")'>Discard</button></div>";
  });
  meta.warnings.forEach(function(w,i){ if(WDISM[i]) return; h += "<div class='warn'>"+IC.warn+"<span style='flex:1'>"+esc(w)+"</span><button class='warn-x' onclick='DashCore.dismissWarn("+i+")' title='Dismiss'>"+IC.x+"</button></div>"; });
  h += todayBlock();
  const kb = keyBanner();
  // Top of the page, right under the warnings: KEY TASKS beside Today (two
  // columns when there is room, stacked otherwise). Either may be absent.
  let calH = "";
  if(cal.length){
    var cCol = isCollapsed("calendar");
    calH += "<div class='sec'><div class='sec-hdr'><span class='sec-label'>Today</span>" + secChev("calendar") + "</div>";
    if(!cCol){
      calH += "<div class='cal-list'>"
        + cal.map(function(e){var ad=e.allDay===true||e.start==="all-day";var t=e.time||(e.start&&e.end&&!ad?e.start+"–"+e.end:e.start&&!ad?e.start:"");return "<div class='cal-row'><span class='cal-time'>"+(ad?"":esc(t))+"</span><span class='cal-ev'>"+esc(e.title)+"</span>"+(ad?"<span class='cal-ad'>all day</span>":"")+"</div>";}).join("")
        + "</div>";
    }
    calH += "</div>";
  }
  h += (kb && calH) ? "<div class='kt-row'>"+kb+calH+"</div>" : (kb + calH);
  if(meta.summary){
    var bCol = isCollapsed("brief");
    h += "<div class='sec'><div class='sec-hdr'><span class='sec-label'>Brief</span>" + secChev("brief") + "</div>";
    if(!bCol) h += "<div class='summary'>" + esc(meta.summary) + "</div>";
    h += "</div>";
  }

  if(M.braindump){
    var hasSR = !!(window.SpeechRecognition || window.webkitSpeechRecognition);
    var micBtns = hasSR
      ? "<button class='btn-mic"+(_micActive?" mic-on":"")+"' onclick='DashCore.toggleMic()' title='"+ (_micActive?"Stop recording":"Voice input")+"'>"+(_micActive?"\u23f9":"\uD83C\uDF99")+"</button>"
        +"<button class='btn-mic-lang' onclick='DashCore.toggleMicLang()' title='Switch language'>"+(_micLang==="es-ES"?"ES":"EN")+"</button>"
      : "";
    h += "<div class='sec bd-sec-top'><div class='sec-hdr'><span class='sec-label'>Braindump</span></div>"
      + "<div class='bd-capture'>"
      + "<textarea id='bd-t' placeholder='Drop a thought, a note, a meeting log\u2026'></textarea>"
      + "<div id='bd-interim' class='bd-interim' style='display:none'></div>"
      + "<div class='bd-bar'><select id='bd-k'>"
      + "<option value='note'>note</option><option value='meeting'>meeting</option>"
      + "<option value='idea'>idea</option><option value='decision'>decision</option>"
      + "</select><span class='err' id='bd-err'></span>"
      + micBtns
      + "<button class='btn btn-p' onclick='DashCore.addBraindump()'>"+IC.plus+" Add</button></div></div></div>";
  }
  h += "<div class='cols'>";
  const created = effCreated().filter(function(t){ return !t.parent; });
  // items that declare a parent pointing to another brief item are subtasks — don't show top-level
  const briefNumSet = new Set(items.map(function(i){ return i.number; }));
  (M.sections||[]).forEach(function(sec){
    const all    = items.filter(sec.filter).filter(function(i){ return !i.parent || !briefNumSet.has(i.parent); });
    const hidden = hideSettled ? all.filter(isSettled) : [];
    let   list   = hideSettled ? all.filter(i=>!isSettled(i)) : all;
    // snoozed cards are removed from view for today; collect before starred sort
    const snoozed = list.filter(i=>isSnoozed(i.number));
    list = list.filter(i=>!isSnoozed(i.number));
    // starred first, original order preserved within each group
    list = list.filter(i=>isStarred(i.number)).concat(list.filter(i=>!isStarred(i.number)));
    if(!all.length && !sec.allowNew) return;
    var sId = "sec-"+sec.label.toLowerCase().replace(/[^a-z0-9]+/g,"-");
    var sCol = isCollapsed(sId);
    h += "<div class='sec'><div class='sec-hdr'><span class='sec-label'>"+esc(sec.label)+"</span>"
       + "<div class='sec-r'>"
       + (sec.allowNew?"<button class='sec-add' onclick='event.stopPropagation();DashCore.toggleNew()'>"+IC.plus+" new</button>":"")
       + secChev(sId)
       + "</div></div>";
    if(!sCol && sec.allowNew && showNF){
      h += "<div class='nform'>"
        + "<div class='field'><label>Title</label><input id='nt-t' type='text' placeholder='Admin \u2014 submit X'></div>"
        + "<div class='grid' style='grid-template-columns:1fr 1fr 1fr'>"
        + "<div class='field'><label>Topic</label><select id='nt-tp'>"
        + (M.topics||[]).map(t=>"<option>"+esc(t)+"</option>").join("")+"</select></div>"
        + "<div class='field'><label>Reminder</label><input id='nt-d' type='date' value='"+TODAY+"'></div>"
        + "<div class='field'><label>Deadline</label><input id='nt-dl' type='date'></div></div>"
        + "<div class='field'><label>Note (optional)</label><textarea id='nt-n' placeholder='Context\u2026'></textarea></div>"
        + "<p class='err' id='nt-err'></p>"
        + "<div class='pbtns' style='margin-top:8px'><button class='btn' onclick='DashCore.toggleNew()'>Cancel</button>"
        + "<button class='btn btn-p' onclick='DashCore.addTask()'>Add</button></div></div>";
    }
    if(!sCol) h += list.map(card).join("");
    if(!sCol && sec.allowNew){
      h += created.map(function(t){
        const p=panels["nt-"+t.cid]||{}, dcs=dc(t.due);
        const done=!!t.done, star=!!STAR[t.cid];
        // Same card structure/button order as card() for existing items:
        // star, done, log, date, then a final-slot button (remove, standing
        // in for the github-link slot a real item doesn't have yet). Snooze
        // is the only button intentionally dropped \u2014 nothing to hide for
        // the rest of today on something that isn't saved anywhere yet.
        return "<div class='card isnew"+(dcs?" "+dcs:"")+(done?" done":"")+(star?" starred":"")+"'>"
          + "<div class='card-row'><span class='card-title"+(done?" struck":"")+"'>"+esc(t.title)+"</span><div class='acts'>"
          + "<button class='act"+(star?" on-star":"")+"' onclick='DashCore.toggleStarNt("+jsa(t.cid)+")' title='"+(star?"Unstar":"Star \u2014 mark as important or active")+"'>"+(star?IC.starOn:IC.star)+"</button>"
          + "<button class='act"+(done?" on-green":"")+"' onclick='DashCore.toggleNtDone("+jsa(t.cid)+")' title='"+(done?"Undo":"Done")+"'>"+IC.check+"</button>"
          + "<button class='act"+(p.log?" on":"")+(t.log&&!p.log?" on-green":"")+"' onclick='DashCore.toggleNtP("+jsa(t.cid)+",\"log\")' title='Log a note'>"+IC.msg+"</button>"
          + "<button class='act"+(p.date?" on":"")+"' onclick='DashCore.toggleNtP("+jsa(t.cid)+",\"date\")' title='Reminder / deadline'>"+IC.cal+"</button>"
          + "<button class='act rm' onclick='DashCore.rmTask("+jsa(t.cid)+")' title='Remove'>"+IC.x+"</button>"
          + "</div></div><div class='card-meta'>"+ttag(t.topic)
          + (t.due?"<span class='chip "+dcs+"'>"+fd(t.due)+"</span>":"")
          + (t.deadline?"<span class='chip dl "+dc(t.deadline)+"'>deadline "+fd(t.deadline)+"</span>":"")
          + (t.log?"<span class='chip logged'>"+IC.msg+" note</span>":"")
          + (done?"<span class='chip logged'>will create+close</span>":"")
          + (t.queued?"<span class='chip queued'>queued</span>":"<span class='chip unsaved'>unsaved</span>")
          + "</div>"
          + (t.note?"<div class='cnote'>"+esc(t.note)+"</div>":"")
          + (p.log?"<div class='panel'><textarea id='nlt-"+esc(t.cid)+"' placeholder='Note\u2026'>"+esc(t.log||"")+"</textarea>"
             + "<div class='pbtns'><button class='btn' onclick='DashCore.toggleNtP("+jsa(t.cid)+",\"log\")'>Cancel</button>"
             + "<button class='btn btn-p' onclick='DashCore.saveNtLog("+jsa(t.cid)+")'>Save</button></div></div>":"")
          + (p.date?"<div class='panel'><div class='grid' style='display:grid;grid-template-columns:1fr 1fr;gap:8px'>"
             + "<div class='field'><label>Reminder</label><input type='date' id='ndt-"+esc(t.cid)+"' value='"+esc(t.due||"")+"'></div>"
             + "<div class='field'><label>Deadline</label><input type='date' id='ndl-"+esc(t.cid)+"' value='"+esc(t.deadline||"")+"'></div></div>"
             + "<div class='pbtns'><button class='btn' onclick='DashCore.toggleNtP("+jsa(t.cid)+",\"date\")'>Cancel</button>"
             + "<button class='btn btn-p' onclick='DashCore.saveNtDate("+jsa(t.cid)+")'>Set</button></div></div>":"")
          + "</div>";
      }).join("");
    }
    if(!sCol && hidden.length){
      h += "<div class='hidden-row'>"+hidden.length+" hidden until applied"
         + " <button class='lnk' onclick='DashCore.toggleHide()'>show</button></div>";
    }
    if(!sCol && snoozed.length){
      h += "<div class='hidden-row'>" + IC.moon + " " + snoozed.length + " snoozed today"
         + snoozed.map(function(i){ return " &middot; <button class='lnk' onclick='DashCore.toggleSnooze("+i.number+")' title='Un-snooze'>#"+i.number+"</button>"; }).join("")
         + (snoozed.length > 1 ? " &middot; <button class='lnk' onclick='DashCore.unsnoozeSection([" + snoozed.map(function(i){return i.number;}).join(",") + "])' title='Un-snooze all'>unsnooze all</button>" : "")
         + "</div>";
    }
    h += "</div>";
  });

  if(M.inbox && inboxItems().length){
    const all      = inboxItems();
    // Backstop: build_brief.py's validate_brief() should refuse to write a
    // brief with a missing/duplicate inbox id, but if one ever gets through
    // anyway, don't let dismiss/convert silently no-op on it — that's exactly
    // how the 2026-09-28 bug went undetected. Say so loudly instead.
    (function(){
      const seen = {};
      all.forEach(function(x){
        if(!x.id){ console.error("[rfl-ops] inbox item has no id — dismiss/convert will silently do nothing for it:", x); return; }
        if(seen[x.id]) console.error("[rfl-ops] duplicate inbox id, actions will collide:", x.id, x);
        seen[x.id] = true;
      });
    })();
    const dismissed= all.filter(x => { const s=effIb(x.id); return s && s.status==="dismissed"; });
    const tasked   = all.filter(x => { const s=effIb(x.id); return s && s.status==="task"; });
    // dismissed always hidden; tasked follows hideSettled
    const list     = all.filter(x => {
      const s = effIb(x.id);
      if(!s) return true;
      if(s.status === "dismissed") return false;
      return !hideSettled;
    });
    var ibCol = isCollapsed("inbox");
    h += "<div class='sec'><div class='sec-hdr'><span class='sec-label'>Inbox</span>"
       + "<div class='sec-r'><span class='sec-note'>from email \u00b7 not issues yet</span>" + secChev("inbox") + "</div></div>";
    if(!ibCol) h += list.map(function(x){
      const st = effIb(x.id);
      const l  = lib(x.id);
      const unsaved = (l !== undefined) && (l === null ? !!jib(x.id) : (!jib(x.id) || jib(x.id).status !== l.status));
      const p  = panels["ib-"+x.id] || {};
      const done = st && st.status === "dismissed";
      const tasked = st && st.status === "task";
      return "<div class='card ib"+(done?" done":"")+"'>"
        + "<div class='card-row'><span class='card-title"+(done?" struck":"")+"'>"+esc(ibTitle(x))+"</span>"
        + "<div class='acts'>"
        + "<button class='act"+(p.open?" on":"")+(tasked?" on-green":"")+"' onclick='DashCore.toggleIB("+jsa(x.id)+")' title='Turn into a task'>"+IC.plus+"</button>"
        + "<button class='act"+(done?" on":"")+"' onclick='DashCore.dismissInbox("+jsa(x.id)+")' title='"+(done?"Undo dismiss":"Dismiss")+"'>"+IC.x+"</button>"
        + (safeUrl(x.url)?"<a class='act' href='"+esc(safeUrl(x.url))+"' target='_blank' rel='noopener' title='Open message'>"+IC.ext+"</a>":"")
        + "</div></div>"
        + "<div class='card-meta'>"
        + "<span class='chip src'>"+esc(x.source||"email")+"</span>"
        + (x.from?"<span class='chip'>"+esc(x.from)+"</span>":"")
        + (x.received?"<span class='chip'>"+fd(String(x.received).slice(0,10))+"</span>":"")
        + (tasked?"<span class='chip logged'>\u2192 task</span>":"")
        + (unsaved?"<span class='chip unsaved'>unsaved</span>":(st?"<span class='chip queued'>queued</span>":""))
        + "</div>"
        + (x.note?"<div class='cnote'>"+esc(x.note)+"</div>":"")
        + (p.open?"<div class='panel'>"
            + "<div class='field'><label>Task title</label><input id='ib-t-"+esc(x.id)+"' type='text' value='"+esc(x.suggest||ibTitle(x))+"'></div>"
            + "<div class='grid' style='display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:8px 0'>"
            + "<div class='field'><label>Topic</label><select id='ib-tp-"+esc(x.id)+"'>"
            + (M.topics||[]).map(t=>"<option"+(t===(x.topic||"")?" selected":"")+">"+esc(t)+"</option>").join("")+"</select></div>"
            + "<div class='field'><label>Due date</label><input id='ib-d-"+esc(x.id)+"' type='date' value='"+esc(x.suggestDue||TODAY)+"'></div></div>"
            + "<div class='field'><label>Note (optional)</label><textarea id='ib-n-"+esc(x.id)+"'>"+esc(x.note||"")+"</textarea></div>"
            + "<p class='err' id='ib-err-"+esc(x.id)+"'></p>"
            + "<div class='pbtns'><button class='btn' onclick='DashCore.toggleIB("+jsa(x.id)+")'>Cancel</button>"
            + "<button class='btn btn-p' onclick='DashCore.convertInbox("+jsa(x.id)+")'>Create task</button></div></div>":"")
        + "</div>";
    }).join("");
    if(!ibCol && dismissed.length){
      h += "<div class='hidden-row'>" + IC.x + " " + dismissed.length + " dismissed"
         + dismissed.map(function(x){ return " &middot; <button class='lnk' onclick='DashCore.undoInbox("+jsa(x.id)+")' title='Undo'>"+esc(ibTitle(x).length>28?ibTitle(x).slice(0,26)+"\u2026":ibTitle(x))+"</button>"; }).join("")
         + "</div>";
    }
    if(!ibCol && hideSettled && tasked.length){
      h += "<div class='hidden-row'>"+tasked.length+" \u2192 task"
         + " <button class='lnk' onclick='DashCore.toggleHide()'>show</button></div>";
    }
    h += "</div>";
  }

  if(M.braindump){
    const bd = effBraindump();
    if(bd.length){
      var bdCol = isCollapsed("braindump");
      h += "<div class='sec bd-sec'><div class='sec-hdr'><span class='sec-label'>Braindumps</span>"
         + "<div class='sec-r'><span class='sec-note'>"+bd.length+" entr"+(bd.length===1?"y":"ies")+"</span>" + secChev("braindump") + "</div></div>";
      if(!bdCol){
        h += bd.map(function(b){
          const t = new Date(b.ts);
          const ep = bdPanels[b.id] || {};
            return "<div class='bd-item'>"
            + "<div class='bd-head'><span class='bd-ts'>"+esc(isNaN(t)?b.ts:hhmm(t))+"</span>"
            + "<span class='bd-kind bd-"+esc(b.kind||"note")+"'>"+esc(b.kind||"note")+"</span>"
            + (b.queued?"<span class='chip queued'>queued</span>":"<span class='chip unsaved'>unsaved</span>")
            + "<button class='act"+(ep.editing?" on":"")+"' onclick='DashCore.toggleBDEdit("+jsa(b.id)+")'  title='Edit'>"+IC.edit+"</button>"
            + "<button class='act rm' onclick='DashCore.rmBraindump("+jsa(b.id)+")'  title='Remove'>"+IC.x+"</button></div>"
            + (ep.editing
              ? "<div class='panel'><textarea id='bdet-"+esc(b.id)+"'>"+esc(b.text)+"</textarea>"
                + "<div class='pbtns'><button class='btn' onclick='DashCore.toggleBDEdit("+jsa(b.id)+")'>"+"Cancel</button>"
                + "<button class='btn btn-p' onclick='DashCore.saveBDEdit("+jsa(b.id)+")'>"+"Save</button></div></div>"
              : "<div class='bd-text"+(ep.expanded?" expanded":"")+"' onclick='DashCore.toggleBDExpand("+jsa(b.id)+")'  title='"+(ep.expanded?"Collapse":"Expand")+"'>" + esc(b.text).replace(/\n/g,"<br>") + "</div>")
            + "</div>";
        }).join("");
      }
      h += "</div>";   // .sec
    }
  }
  h += "</div>";   // .cols
  h += "<div class='foot'><span>"+esc(BRIEF.date)+(lastLoad?" \u00b7 "+hhmm(lastLoad):"")
     + (offline?" \u00b7 <span class='offline-tag'>offline, cached "+(cacheTs?hhmm(cacheTs):"?")+"</span>":"")
     + " \u00b7 <span class='build'>build "+BUILD+"</span>"+(nQueued?" \u00b7 "+nQueued+" queued":"")+(nLocal?" \u00b7 "+nLocal+" unsaved":"")+"</span>"
     + "<button class='lnk' onclick='DashCore.resetConfig()'>change repo/token</button></div></div>";

  app.innerHTML = h;
}

// ── start ────────────────────────────────────────────────────────────────────
function start(manifest){
  M = Object.assign({
    id:"dash", title:"dash",
    briefPath:"brief/today.json", changesPath:"brief/today_changes.json",
    topics:[], topicColors:{}, sections:[],
    dateField:{default:"Due", person:"Next follow-up"}
  }, manifest);
  REPO  = ls(K("repo")) || "";
  TOKEN = ls(K("pat"))  || "";
  const hv = ls(K("hide"));
  hideSettled = (hv === null) ? true : (hv === "1");
  document.title = M.title;
  document.getElementById("overlay").addEventListener("click", function(e){
    if(e.target.id==="overlay") closeModal();
  });
  document.addEventListener("visibilitychange", function(){
    if(document.hidden || view!=="ready") return;
    if(offline) { loadBrief(); return; }             // signal may be back — try a real refresh
    if(lastLoad && (Date.now()-lastLoad.getTime())>600000) { loadBrief(); return; }
    if(localCount()) push(true);                     // queued edits left over — flush quietly
  });
  // Fires when the browser regains connectivity. Not fully reliable on every
  // platform (some mobile browsers don't dispatch it), so the visibilitychange
  // check above and the interval below are backstops for the same thing.
  window.addEventListener("online", function(){
    if(view!=="ready") return;
    if(offline) loadBrief(); else if(localCount()) push(true);
  });
  setInterval(function(){
    if(view!=="ready" || saving) return;
    if(offline) loadBrief();
    else if(localCount()) push(true);
  }, 60000);
  // When user types in the braindump textarea while mic is on, treat the
  // current value as the new base so the next recognition result appends.
  document.addEventListener("input", function(e){
    if(e.target && e.target.id === "bd-t" && _micActive){
      _micBase = e.target.value; _micFinal = "";
    }
  });
  loadBrief();
}

return {
  start, loadBrief, saveConfig, resetConfig,
  setCh, toggleP, saveLog, saveDate,
  addTask, rmTask, toggleNew:function(){ showNF=!showNF; render(); },
  toggleBD, addBraindump, rmBraindump, toggleBDEdit, saveBDEdit, toggleMic, toggleMicLang,
  dismissInbox, undoInbox, toggleIB, convertInbox,
  toggleStar, toggleSnooze, unsnoozeSection, push, toggleHide, toggleSection, dismissWarn, toggleSubForm, addSubtask, toggleBDExpand, closeModal, toggleTask,
  toggleNtP, saveNtLog, saveNtDate, toggleStarNt, toggleNtDone,
  adoptOrphans, dropOrphans, pickKey
};
})();
// ─── Theme toggle — global scope so onclick attrs in core.js HTML work ────────
function themeIcon(t){
  if(t==='dark')  return '<svg width="14" height="14" viewBox="0 0 14 14" fill="none"><path d="M12 9.5A5.5 5.5 0 014.5 2a5.5 5.5 0 100 10 5.5 5.5 0 007.5-2.5z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>';
  if(t==='light') return '<svg width="14" height="14" viewBox="0 0 14 14" fill="none"><circle cx="7" cy="7" r="3" stroke="currentColor" stroke-width="1.2"/><path d="M7 1v2M7 11v2M1 7h2M11 7h2M3.2 3.2l1.4 1.4M9.4 9.4l1.4 1.4M10.8 3.2l-1.4 1.4M4.6 9.4l-1.4 1.4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>';
  return '<svg width="14" height="14" viewBox="0 0 14 14" fill="none"><circle cx="7" cy="7" r="5.5" stroke="currentColor" stroke-width="1.2"/><path d="M7 1.5v11" stroke="currentColor" stroke-width="1.2"/><path d="M7 1.5A5.5 5.5 0 0112.5 7 5.5 5.5 0 017 12.5z" fill="currentColor" opacity=".3"/></svg>';
}
function applyTheme(t){
  if(t==='auto'){document.documentElement.removeAttribute('data-theme');}
  else{document.documentElement.setAttribute('data-theme',t);}
  localStorage.setItem('dash:theme',t);
  var btn=document.getElementById('theme-btn');
  if(btn){btn.innerHTML=themeIcon(t);btn.title='Theme: '+t;}
}
function toggleTheme(){
  var CYCLE=['auto','light','dark'];
  var cur=localStorage.getItem('dash:theme')||'auto';
  applyTheme(CYCLE[(CYCLE.indexOf(cur)+1)%CYCLE.length]);
}









