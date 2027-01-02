/* =====================================================================
   CMS — CLIENT MEETING FREQUENCY AND THE NEXT ARC MEETING (31-12-2026, b2c_Changes §3)

   Asked: a Meeting Frequency button on the client's profile, beside Send Form; a frequency of 1–6 months; the
   client's next meeting date set in the ARC; a frequency set on the client comes before the category's schedule;
   the ARC → RMS workflow unchanged; when a meeting is completed and closed, the next one is worked out from the
   frequency (closed 15 January, every 3 months → 15 April).

   The frequency is client.meetingFrequencyMonths (1–6; empty = by category). The one calculation every next
   review goes through (nextReviewDateFrom / arcNextDate, in index.html) reads it first — the review close, the
   ARC cycle when a review meeting is completed, Convert to RMS, scheduling a review by hand — so nothing about
   the ARC → RMS steps changes: only the interval they use.

   "Next meeting in the ARC": the review already booked for the client in the ARC is moved to that date (its
   earlier date kept in rescheduleHistory); with none booked, one is booked, as Schedule Review does.
   ===================================================================== */
function mfSuggest(client, months){
  const today = new Date().toISOString().slice(0, 10);
  const from = client.lastMeetingDate || client.lastReviewDate || today;
  let d = months ? addInterval(from, months, 'Months') : (nextReviewDateFrom(client.clientCategory, from) || '');
  while(d && d < today && months) d = addInterval(d, months, 'Months');      // a long-ago last meeting: the next one still to come
  return d;
}
function mfOpen(clientId){
  const c = recById(DB.clients, clientId); if(!c) return;
  const cur = clientMeetingMonths(c);
  const booked = typeof arcFindFutureReview === 'function' ? arcFindFutureReview(c.id) : null;
  const catLabel = typeof arcFrequencyLabel === 'function' ? arcFrequencyLabel(c.clientCategory) : '';
  openModal('Meeting Frequency — ' + esc(c.cmsName || ''), `
    <div class="small-note" style="margin-top:0">Category <b>${esc(c.clientCategory || 'not set')}</b> · ${esc(catLabel || '—')}. A frequency set here comes before the
      category's: every next review — when a review is closed, or a review meeting completed in the ARC — is counted from it.</div>
    <div class="field"><label>Meeting frequency</label>
      <select id="f_mfMonths" onchange="mfRefreshSuggest('${jsq(c.id)}')">
        <option value="">By category (${esc(catLabel || 'no rule')})</option>
        ${[1, 2, 3, 4, 5, 6].map(n=>`<option value="${n}" ${cur === n ? 'selected' : ''}>Every ${n} month${n === 1 ? '' : 's'}</option>`).join('')}
      </select></div>
    <div class="field"><label>Next meeting date (in the ARC)</label>
      <input type="date" id="f_mfNext" value="${esc(booked ? booked.scheduledDate : '')}">
      <div class="small-note" id="mfHint" style="margin:4px 0 0">${booked ? 'Booked in the ARC for ' + esc(fmtDate(booked.scheduledDate)) + ' (' + esc(booked.status || '') + '). Change the date to move it.'
        : 'No review is booked in the ARC. Pick a date to book one, or leave it empty.'}
        <a href="javascript:void(0)" onclick="document.getElementById('f_mfNext').value = mfSuggest(recById(DB.clients,'${jsq(c.id)}'), Number(document.getElementById('f_mfMonths').value) || 0)">Use the frequency's date</a></div></div>
    <div class="small-note">Last meeting: ${c.lastMeetingDate ? esc(fmtDate(c.lastMeetingDate)) : '—'}</div>`,
    `<button class="btn" onclick="closeModal()">Cancel</button><button class="btn primary" id="mfSave" onclick="mfSave('${jsq(c.id)}')">Save</button>`);
}
function mfRefreshSuggest(clientId){
  const c = recById(DB.clients, clientId), el = document.getElementById('f_mfNext');
  if(c && el && !el.value) el.value = mfSuggest(c, Number(document.getElementById('f_mfMonths').value) || 0);
}
async function mfSave(clientId, values){
  const c = recById(DB.clients, clientId); if(!c) return false;
  if(!can('CMS', 'edit')){ alert('You do not have permission to change this client.'); return false; }
  const v = values || {months: (document.getElementById('f_mfMonths') || {}).value || '', next: (document.getElementById('f_mfNext') || {}).value || ''};
  const months = Number(v.months) || 0;
  if(months && (months < 1 || months > 6)){ alert('The frequency is 1 to 6 months.'); return false; }
  const was = clientMeetingMonths(c);
  const changes = [];
  if(was !== months){
    if(months) c.meetingFrequencyMonths = months; else delete c.meetingFrequencyMonths;
    changes.push({field: 'Meeting frequency', oldValue: was ? was + ' months' : 'By category', newValue: months ? months + ' months' : 'By category'});
  }
  let booked = typeof arcFindFutureReview === 'function' ? arcFindFutureReview(c.id) : null;
  const next = String(v.next || '').slice(0, 10);
  let mtgSaved = false;
  if(next && (!booked || booked.scheduledDate !== next)){
    if(!can('Meetings', booked ? 'edit' : 'create')){ alert('Setting the next meeting in the ARC needs permission to ' + (booked ? 'edit' : 'schedule') + ' meetings.'); return false; }
    if(booked){
      booked.rescheduleHistory = (booked.rescheduleHistory || []).concat([{from: booked.scheduledDate, to: next, at: new Date().toISOString(), by: currentUser, reason: 'Next meeting set from the client\u2019s Meeting Frequency'}]);
      changes.push({field: 'Next meeting (ARC)', oldValue: fmtDate(booked.scheduledDate), newValue: fmtDate(next)});
      booked.scheduledDate = next;
    } else {
      booked = {id: uid('MTG'), isArc: true, subject: (typeof arcReviewTypeDefault === 'function' ? arcReviewTypeDefault() : 'Review Meeting') + ' — ' + (c.cmsName || ''),
        clientId: c.id, meetingType: typeof arcReviewTypeDefault === 'function' ? arcReviewTypeDefault() : 'Review Meeting', scheduledDate: next, scheduledTime: '',
        assignTo: c.rmName || currentUser, status: 'Scheduled', arcCategory: c.clientCategory || '', arcRuleSnapshot: months ? months + ' Months (client)' : '',
        createdAt: new Date().toISOString(), createdBy: currentUser, createdVia: 'Meeting Frequency'};
      DB.meetings.push(booked);
      changes.push({field: 'Next meeting (ARC)', oldValue: '', newValue: fmtDate(next) + ' — booked'});
    }
    c.nextReviewDate = next; c.nextMeetingDate = next; c.nextReviewMeetingId = booked.id;
    mtgSaved = true;
  }
  if(!changes.length){ if(!values) closeModal(); return true; }
  if(mtgSaved) await save('meetings');
  await save('clients');
  await logAudit('CMS', c.id, 'Meeting Frequency Updated', changes);
  if(!values){ closeModal(); render(); }
  return true;
}
