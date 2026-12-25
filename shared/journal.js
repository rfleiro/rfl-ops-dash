/* shared/journal.js — one careful way to add changes to the journal.
 *
 * The journal (brief/ops/today_changes.json) is written by more than one page.
 * A page must never save a copy it loaded earlier: it would wipe what another
 * page or device saved in between. So every save here
 *   1. reads the brief's date and the journal again, just before writing;
 *   2. refuses when the journal is from an earlier day and still holds entries
 *      that have not been applied (the end of day has to run first);
 *   3. lets the caller change only its own entries in that fresh copy;
 *   4. writes with the file's version, and starts over if someone else saved
 *      in the meantime.
 * Keys it does not know are carried through untouched.
 */
(function(){
"use strict";
const API = "https://api.github.com";
const OWN = ["date","updated","changes","created","braindump","inbox","days"];

function b64utf8(b64){
  const bin = atob(String(b64 || "").replace(/\s/g,""));
  const b = new Uint8Array(bin.length);
  for(let i=0;i<bin.length;i++) b[i] = bin.charCodeAt(i);
  return new TextDecoder("utf-8").decode(b);
}
function utf8b64(str){
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for(let i=0;i<bytes.length;i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}
function empty(date){ return {date:date, updated:null, changes:{}, created:[], braindump:[], inbox:{}}; }
function isObj(v){ return !!v && typeof v === "object" && !Array.isArray(v); }
// Anything waiting to be applied? "days" is read for the daily log, not applied,
// and "focus" is a retired key: neither counts.
function hasContent(j){
  if(!isObj(j)) return false;
  if(Object.keys(isObj(j.changes) ? j.changes : {}).length) return true;
  if((Array.isArray(j.created) ? j.created : []).length) return true;
  if((Array.isArray(j.braindump) ? j.braindump : []).length) return true;
  if(Object.keys(isObj(j.inbox) ? j.inbox : {}).length) return true;
  return Object.keys(j).some(function(k){
    if(OWN.indexOf(k) >= 0 || k === "focus") return false;
    const v = j[k];
    if(v == null) return false;
    if(typeof v === "object") return Object.keys(v).length > 0;
    return v !== "" && v !== false;
  });
}
function fail(code, message, extra){
  const e = new Error(message); e.code = code;
  if(extra) Object.keys(extra).forEach(function(k){ e[k] = extra[k]; });
  return e;
}
async function call(token, path, method, body){
  const h = {"Authorization":"Bearer " + token, "Accept":"application/vnd.github+json", "X-GitHub-Api-Version":"2022-11-28"};
  if(body) h["Content-Type"] = "application/json";
  let r;
  try{
    r = await fetch(API + path, {method:method || "GET", headers:h, body:body ? JSON.stringify(body) : undefined, cache:"no-store"});
  }catch(e){ throw fail("offline", "Can\u2019t reach GitHub. Check your connection."); }
  return r;
}
async function readFile(cfg, path){
  const r = await call(cfg.token, "/repos/" + cfg.repo + "/contents/" + path + "?ref=HEAD&t=" + Date.now());
  if(r.status === 404) return null;
  if(r.status === 401) throw fail("auth", "The token on this device is invalid or revoked.");
  if(!r.ok) throw fail("read", "GitHub answered " + r.status + " when reading " + path + ".");
  const f = await r.json();
  let data;
  try{ data = JSON.parse(b64utf8(f.content)); }
  catch(e){ throw fail("parse", path + " could not be read as JSON. Nothing was written."); }
  return {sha:f.sha, data:data};
}

/* save(cfg, mutate)
 *   cfg     {repo, token, journalPath, briefPath, who}
 *   mutate  function(journal): change journal.changes (or other own entries) in
 *           place. It can run more than once, each time on a fresh copy.
 * Resolves with the journal as written. Rejects with an Error whose .code is one of
 * offline, auth, read, parse, nobrief, stale, forbidden, conflict, write.
 */
async function save(cfg, mutate){
  for(let attempt = 0; attempt < 4; attempt++){
    const brief = await readFile(cfg, cfg.briefPath);
    const briefDate = brief && brief.data && brief.data.date;
    if(!/^\d{4}-\d{2}-\d{2}$/.test(String(briefDate || "")))
      throw fail("nobrief", "The brief has no date, so the journal\u2019s day cannot be told. Nothing was written.");
    const file = await readFile(cfg, cfg.journalPath);
    let j;
    if(!file){
      j = empty(briefDate);
    }else if(!isObj(file.data)){
      throw fail("parse", "The journal is not in the expected shape. Nothing was written.");
    }else{
      const p = file.data;
      const pd = String(p.date || "");
      if(pd === briefDate || pd > briefDate){
        j = p;                                   // today's journal, or one started after the brief
      }else if(hasContent(p)){
        throw fail("stale", "The journal still holds entries from " + (pd || "an earlier day")
          + " that have not been applied. Nothing was written. Run end of day in chat first.", {staleDate:pd});
      }else{
        j = empty(briefDate);                    // an empty leftover: start today's, keep foreign keys and days
        Object.keys(p).forEach(function(k){ if(OWN.indexOf(k) < 0 || k === "days") j[k] = p[k]; });
      }
    }
    if(!isObj(j.changes)) j.changes = {};
    if(!Array.isArray(j.created)) j.created = [];
    if(!Array.isArray(j.braindump)) j.braindump = [];
    if(!isObj(j.inbox)) j.inbox = {};
    mutate(j);
    j.updated = new Date().toISOString();
    const body = {message:(cfg.who || "dash") + ": journal " + j.date, content:utf8b64(JSON.stringify(j, null, 2) + "\n")};
    if(file) body.sha = file.sha;
    const r = await call(cfg.token, "/repos/" + cfg.repo + "/contents/" + cfg.journalPath, "PUT", body);
    if(r.ok) return j;
    if(r.status === 409 || r.status === 422) continue;   // someone else saved in between: read again
    if(r.status === 401) throw fail("auth", "The token on this device is invalid or revoked.");
    if(r.status === 403 || r.status === 404)
      throw fail("forbidden", "The token on this device cannot write the journal (it needs Contents: read and write).");
    throw fail("write", "GitHub answered " + r.status + " when saving the journal.");
  }
  throw fail("conflict", "The journal kept changing while saving. Nothing was lost here: try again.");
}

window.DashJournal = {save:save, hasContent:hasContent, empty:empty, b64utf8:b64utf8};
})();
