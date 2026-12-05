/* CMS SHOWS WHAT THE LEAD CARRIED IN LMS.

   Converting a lead copies every field onto the client, but the client
   form never showed the lead's source, the referrer, the relationship
   and operations members and the rest. They are a section of their own
   now: shown, filled from the record, and saved back. */
const {suite} = require('../lib/harness');

suite(async t => {
  await t.step('a client converted from a lead, as conversion leaves it', async () => {
    await t.eval(async () => {
      DB.clients = DB.clients.filter(c => c.id !== 'ZZLF-C1').concat([{id: 'ZZLF-C1', cmsName: 'ZZ Lead Fields', mobile: '9876500001',
        productCategory: 'Investment', investmentsStatus: 'Active', familyOrIndividual: 'Individual', sourceOfIncome: 'Salary', rmName: currentUser, lmsSource: 'Client Referral',
        referrerClientId: '', relationshipMember: currentUser, operationsMember: currentUser, callType: 'Inbound',
        productInterest: 'PMS', occupation: 'ZZ Trader', description: 'ZZ met at seminar', lmsOwner: currentUser,
        createdAt: new Date().toISOString()}]);
      await save('clients');
    });
    return 'lmsSource Client Referral, relationship and operations members, call type, interest, notes';
  });

  await t.step('Edit Client has a Lead Details (from LMS) section, filled from the record', async () => {
    const r = await t.eval(async () => {
      openClientForm('ZZLF-C1');
      await new Promise(r => setTimeout(r, 200));
      const v = k => { const el = document.getElementById('f_' + k); return el ? el.value : null; };
      const sec = !!document.querySelector('[data-cms-group="Lead Details (from LMS)"]');
      const refShown = (document.getElementById('fieldwrap_f_referrerClientId') || {style: {}}).style.display !== 'none';
      return {sec, source: v('lmsSource'), rel: v('relationshipMember'), ops: v('operationsMember'), call: v('callType'),
        interest: v('productInterest'), occ: v('profession'), desc: v('description'), refShown};
    });
    if(!r.sec || r.source !== 'Client Referral' || !r.rel || !r.ops || r.call !== 'Inbound' || r.interest !== 'PMS'
       || r.occ !== 'ZZ Trader' || r.desc !== 'ZZ met at seminar' || !r.refShown) throw new Error(JSON.stringify(r));
    return 'Lead Source = Client Referral (with the referring-client box), members, call type, interest, occupation (as Profession) and notes all shown';
  });

  await t.step('a change there is saved on the client', async () => {
    const r = await t.eval(async () => {
      const el = document.getElementById('f_lmsSource'); el.value = 'Website'; cmsFormRefresh();
      document.getElementById('f_profession').value = 'ZZ Doctor';
      const saw = []; const old = window.alert; window.alert = m => saw.push(m);
      await saveClient('ZZLF-C1');
      const errs = [...document.querySelectorAll('.field-error, .err-msg')].map(e => e.textContent).filter(Boolean).slice(0, 5);
      window.alert = old; closeModal();
      const c = DB.clients.find(x => x.id === 'ZZLF-C1');
      return {source: c.lmsSource, occ: c.profession, rm: c.rmName === currentUser, saw, errs};
    });
    if(r.source !== 'Website' || r.occ !== 'ZZ Doctor' || !r.rm) throw new Error(JSON.stringify(r));
    return 'Lead Source Website and occupation saved';
  });

  await t.step('nothing went wrong on the page', async () => { if(t.errors.length) throw new Error(t.errors.join(' | ')); return 'no page errors'; });
});
