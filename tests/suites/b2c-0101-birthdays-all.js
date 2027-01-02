/* 01-01-2027 — Today's Birthdays showed 35 but drew only 12, and nothing was clickable. Synthetic ZZ data. */
const {suite} = require('../lib/harness');
suite(async t => {
  await t.home();
  await t.step('15 ZZ clients with a birthday today', async () => {
    return await t.eval(async ()=>{
      const md = dtToday().slice(5), now = new Date().toISOString();
      for(let i = 0; i < 15; i++) DB.clients.push({id: uid('CLI'), cmsName: 'ZZ Bday ' + String(i).padStart(2, '0'), dob: '1980-' + md, rmName: currentUser, createdAt: now, createdBy: currentUser, stage: 'Active'});
      await save('clients');
      return dtCelebrations().bday.filter(x=>/^ZZ Bday/.test(x.name)).length + ' listed';
    });
  });
  await t.step('the card shows 12 and "View all"; the count and the link open every one; search narrows; a name opens the client', async () => {
    const r = await t.eval(async ()=>{
      window._dt = null; navigate('dashboard'); dtTab('home'); await new Promise(z=>setTimeout(z, 200));
      const card = document.getElementById('dtCel_bday'), total = dtCelebrations().bday.length;
      const shown = card.querySelectorAll('.dt-person').length, link = card.querySelector('.dt-cel-all');
      const n = card.querySelector('button.dt-cel-n'); n.click(); await new Promise(z=>setTimeout(z, 80));
      const all = document.querySelectorAll('#dtCelList .dt-person').length;
      const q = document.getElementById('dtCelQ'); q.value = 'zz bday 07'; q.dispatchEvent(new Event('input')); await new Promise(z=>setTimeout(z, 30));
      const one = Array.from(document.querySelectorAll('#dtCelList .dt-person')).map(p=>p.textContent.trim());
      const id = DB.clients.find(c=>c.cmsName === 'ZZ Bday 07').id;
      document.querySelector('#dtCelList .dt-person').click(); await new Promise(z=>setTimeout(z, 200));
      return {total, shown, link: link && link.textContent, all, one: one.length, first: one[0], view: currentView, arg: window._navArg, id, open: !!document.querySelector('.modal-backdrop.open, .modal.open')};
    });
    if(r.total < 15 || r.shown !== 12 || !/View all/.test(r.link || '') || r.all !== r.total || r.one !== 1 || !/ZZ Bday 07/.test(r.first) || r.view !== 'cms' || r.arg !== r.id) throw new Error(JSON.stringify(r));
    return r.total + ' today · card 12 + "' + r.link + '" · list ' + r.all + ' · search → 1 · opened ' + (r.hash || r.view);
  });
});
