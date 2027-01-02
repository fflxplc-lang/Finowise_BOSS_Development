/* =====================================================================
   GLOBAL BACK BUTTON (31-12-2026)

   Asked: a Back button on every page that follows the person's own path —
   Reports → Client Profile → Clients → CRM → Dashboard — across modules,
   sub-modules, tabs, forms and detail pages; hidden/disabled when there is
   nowhere to go back to; one platform-wide feature, not a button per module.

   How: every screen in BOSS is drawn by render(). At the end of each draw
   navHistRecord() takes a snapshot of WHERE the person is — the page
   (currentView), the record open on it (client, lead, review, task, query,
   transaction, report, blueprint record, Setup tab) and the tab-like choices
   on it (any window._…Tab / …View / …Section / …Panel / …Mode, and the
   tab / view / panel / section / cat of a window._… state object) — and, when
   that differs from the last place, adds it to the history. Typing in a
   search box or changing a filter is not a place, so it is not a step.

   Back (the ← in the top bar, or Alt + ← inside BOSS):
     · an open dialog (a form in a pop-up) is closed first — that is the page
       the person was on before it opened;
     · otherwise the last place is taken off and the one before it is put back
       exactly — the same page, record, tabs and the scroll position it had —
       through navigate(), so every access check still applies;
     · a step that would not change what is on the screen is skipped, so Back
       never looks as if it did nothing.
   The history lives in this browser tab only and holds the last 60 places.
   Nothing here saves data, and every existing in-page "← Back" button keeps
   working as before (each of those is simply one more step forward).
   ===================================================================== */
const NH_MAX = 60;
const nh = {stack: [], restoring: false};

/* The record open on a page: read and written through the page's own variables. */
const NH_REC = [
  ['clientDetailId', ()=>typeof clientDetailId !== 'undefined' ? clientDetailId : null],
  ['leadDetailId', ()=>typeof leadDetailId !== 'undefined' ? leadDetailId : null],
  ['lngDetailId', ()=>typeof lngDetailId !== 'undefined' ? lngDetailId : null],
  ['reviewDetailId', ()=>typeof reviewDetailId !== 'undefined' ? reviewDetailId : null],
  ['queryDetailId', ()=>typeof queryDetailId !== 'undefined' ? queryDetailId : null],
  ['dstDetailId', ()=>typeof dstDetailId !== 'undefined' ? dstDetailId : null],
  ['txnDetailId', ()=>typeof txnDetailId !== 'undefined' ? txnDetailId : null],
  ['activeReport', ()=>typeof activeReport !== 'undefined' ? activeReport : null],
  ['settingsTab', ()=>typeof settingsTab !== 'undefined' ? settingsTab : null],
];
/* page-level tab variables declared with let (not on window) */
const NH_LETS = {
  txnView: [()=>typeof txnView !== 'undefined' ? txnView : undefined, v=>{ txnView = v; }],
  riskProfileTab: [()=>typeof riskProfileTab !== 'undefined' ? riskProfileTab : undefined, v=>{ riskProfileTab = v; }],
  formDetailTab: [()=>typeof formDetailTab !== 'undefined' ? formDetailTab : undefined, v=>{ formDetailTab = v; }],
  cmDupTab: [()=>typeof cmDupTab !== 'undefined' ? cmDupTab : undefined, v=>{ cmDupTab = v; }],
  icView: [()=>typeof icView !== 'undefined' ? icView : undefined, v=>{ icView = v; }],
};
/* dialog-only choices are not places on a page */
const NH_SKIP = new Set(['_mktTab', '_impMapSection']);
const NH_TABLIKE = /^_[A-Za-z0-9]*(Tab|View|Section|Panel|Mode)$/;
const NH_OBJ_KEYS = ['tab', 'view', 'panel', 'section', 'cat'];
const nhSimple = v => v === null || ['string', 'number', 'boolean'].indexOf(typeof v) >= 0;

function nhRecordOf(view){
  if(view === 'lng') return 'lngDetailId';
  const bp = typeof blueprintModuleFor === 'function' ? blueprintModuleFor(view) : null;
  if(bp) return '_bpRec_' + bp.type;
  return {cms: 'clientDetailId', lms: 'leadDetailId', rms: 'reviewDetailId', queries: 'queryDetailId', dst: 'dstDetailId',
    transactions: 'txnDetailId', reports: 'activeReport', settings: 'settingsTab', allocpdf: '_allocPdfId', planoutput: '_planLeadId',
    sevenevents: '_seLeadId'}[view] || '';
}
/* Where the person is now. */
function nhSnapshot(){
  const view = typeof currentView !== 'undefined' ? currentView : '';
  const rec = {};
  NH_REC.forEach(([k, get])=>{ try { const v = get(); if(v !== null && v !== undefined && v !== '') rec[k] = v; } catch(e){} });
  ['_allocPdfId', '_planLeadId', '_seLeadId'].forEach(k=>{ if(nhSimple(window[k]) && window[k] !== null && window[k] !== '') rec[k] = window[k]; });
  const tabs = {}, objs = {}, lets = {};
  Object.keys(window).forEach(k=>{
    if(k.charCodeAt(0) !== 95) return;                        // '_'
    if(k.indexOf('_bpRec_') === 0){ if(nhSimple(window[k]) && window[k] !== null) rec[k] = window[k]; return; }
    if(NH_SKIP.has(k)) return;
    const v = window[k];
    if(NH_TABLIKE.test(k)){ if(nhSimple(v) && v !== undefined) tabs[k] = v; return; }
    if(v && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype){
      const o = {};
      NH_OBJ_KEYS.forEach(p=>{ if(p in v && nhSimple(v[p])) o[p] = v[p]; });
      if(Object.keys(o).length) objs[k] = o;
    }
  });
  Object.keys(NH_LETS).forEach(k=>{ try { const v = NH_LETS[k][0](); if(nhSimple(v)) lets[k] = v; } catch(e){} });
  /* The page's place is the page plus the record open on it — not the Setup tab or report of a page you are not on. */
  const own = nhRecordOf(view);
  const pageRec = {};
  Object.keys(rec).forEach(k=>{
    const pageScoped = ['clientDetailId', 'leadDetailId', 'lngDetailId', 'reviewDetailId', 'queryDetailId', 'dstDetailId', 'txnDetailId', 'activeReport', 'settingsTab', '_allocPdfId', '_planLeadId', '_seLeadId'].indexOf(k) >= 0 || k.indexOf('_bpRec_') === 0;
    if(!pageScoped || k === own) pageRec[k] = rec[k];
  });
  const place = {view, rec: pageRec, tabs, objs, lets};
  place.pageKey = JSON.stringify([view, pageRec]);
  place.key = JSON.stringify([view, pageRec, tabs, objs, lets]);
  const pn = typeof PRODUCT_NAME !== 'undefined' ? PRODUCT_NAME + ' - ' : '';
  const dt = String(document.title || '');
  place.title = (pn && dt.indexOf(pn) === 0 ? dt.slice(pn.length) : dt) || view;
  return place;
}
function nhModalOpen(){
  const o = document.getElementById('overlay');
  return !!(o && o.classList.contains('show'));
}
/* Called at the end of every render(). */
function navHistRecord(){
  try {
    if(typeof inPublicMode === 'function' && inPublicMode()) return;
    const p = nhSnapshot();
    const top = nh.stack[nh.stack.length - 1];
    if(nh.restoring){                                         // the place Back put back is the current one, as drawn
      if(top){ p.scroll = top.scroll; nh.stack[nh.stack.length - 1] = p; } else nh.stack.push(p);
    } else if(!top) nh.stack.push(p);
    else if(top.key !== p.key){
      /* A tab changed inside a dialog is not a step; the page under it has not moved. */
      if(top.pageKey === p.pageKey && nhModalOpen()){ p.scroll = top.scroll; nh.stack[nh.stack.length - 1] = p; }
      else { p.scroll = 0; nh.stack.push(p); if(nh.stack.length > NH_MAX) nh.stack.splice(0, nh.stack.length - NH_MAX); }
    } else top.title = p.title;
  } catch(e){ console.warn('nav history', e); }
  nhPaintButton();
}
function navHistCanGoBack(){ return nhModalOpen() || nh.stack.length > 1; }
function nhPaintButton(){
  const b = document.getElementById('navBackBtn'); if(!b) return;
  const can = navHistCanGoBack();
  const prev = nh.stack[nh.stack.length - 2];
  b.disabled = !can;
  b.classList.toggle('off', !can);
  b.title = !can ? 'Nothing to go back to yet' : nhModalOpen() ? 'Back — close this window' : 'Back to ' + (prev && prev.title || 'the previous page') + '  (Alt + ←)';
  b.setAttribute('aria-label', b.title);
}
function navBackButtonHtml(){
  return `<button class="topnav-icon-btn nav-back-btn off" id="navBackBtn" onclick="navBack()" disabled title="Nothing to go back to yet" aria-label="Back">←</button>`;
}
/* Put a place back exactly. */
function nhRestore(p){
  Object.keys(p.tabs || {}).forEach(k=>{ window[k] = p.tabs[k]; });
  Object.keys(p.objs || {}).forEach(k=>{ if(window[k] && typeof window[k] === 'object') Object.assign(window[k], p.objs[k]); else window[k] = Object.assign({}, p.objs[k]); });
  Object.keys(p.lets || {}).forEach(k=>{ try { NH_LETS[k][1](p.lets[k]); } catch(e){} });
  ['_allocPdfId', '_planLeadId', '_seLeadId'].forEach(k=>{ if(k in (p.rec || {})) window[k] = p.rec[k]; });
  const own = nhRecordOf(p.view);
  const arg = own && p.rec && own in p.rec ? p.rec[own] : (p.view === 'settings' ? '' : undefined);
  if(own && own.indexOf('_bpRec_') === 0 && !(own in (p.rec || {}))) window[own] = null;
  nh.restoring = true;
  try { navigate(p.view, arg); } finally { nh.restoring = false; }
  const s = document.scrollingElement || document.documentElement;
  if(s && p.scroll) s.scrollTop = p.scroll;
}
function navBack(){
  if(nhModalOpen()){ if(typeof closeModal === 'function') closeModal(); nhPaintButton(); return; }
  if(nh.stack.length < 2){ nhPaintButton(); return; }
  const c = document.getElementById('content');
  const before = c ? c.innerHTML : '';
  /* take steps until the screen actually changes (a step can be a place the page no longer shows) */
  for(let i = 0; i < 10 && nh.stack.length > 1; i++){
    nh.stack.pop();
    nhRestore(nh.stack[nh.stack.length - 1]);
    const now = document.getElementById('content');
    if(!now || now.innerHTML !== before) break;
  }
  nhPaintButton();
}
/* where the person had read to on the page they are on, kept for when they come back to it */
let nhScrollTimer = null;
window.addEventListener('scroll', ()=>{
  if(nhScrollTimer) return;
  nhScrollTimer = setTimeout(()=>{ nhScrollTimer = null;
    const s = document.scrollingElement || document.documentElement, top = nh.stack[nh.stack.length - 1];
    if(top && s) top.scroll = s.scrollTop; }, 150);
}, {passive: true});
/* Alt + ← inside BOSS goes Back in BOSS (not out of the site) */
document.addEventListener('keydown', e=>{
  if(!e.altKey || e.key !== 'ArrowLeft' || e.ctrlKey || e.metaKey || e.shiftKey) return;
  const t = e.target, tag = t && t.tagName;
  if(tag === 'INPUT' || tag === 'TEXTAREA' || (t && t.isContentEditable)) return;
  if(typeof inPublicMode === 'function' && inPublicMode()) return;
  if(!navHistCanGoBack()) return;
  e.preventDefault(); navBack();
});
