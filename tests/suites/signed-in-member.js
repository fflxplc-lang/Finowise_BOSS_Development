/* A COLLEAGUE WHO SIGNS IN NEVER SEES THE ADMIN'S SCREEN, NOT EVEN FOR A MOMENT.

   Boot used to run as whoever was first in the team list — the Admin — and
   only found out who had actually signed in at the very end. Any redraw in
   between (a save during the migrations schedules one) drew the Admin's
   name, rail and modules in front of an RM for a second or two on a slow
   server. And an account that matched no team member stayed the Admin for
   the whole session.

   So: every name the top bar ever shows, from the first frame, is recorded
   while the member signs in with the API slowed down to widen the window;
   and an account with no team member gets a page saying so, not the Admin. */
const {suite} = require('../lib/harness');

/* Every distinct name the top bar shows, frame by frame, from the very first
   paint. Installed before the page's own scripts run. */
const WATCH = () => {
  window._shown = []; let last = '';
  const tick = () => {
    const u = document.querySelector('.topnav-user-name span');
    const s = u ? u.textContent.trim() : '';
    if(s && s !== last){ window._shown.push(s); last = s; }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
};

async function makeMember(t, name){
  return t.eval(async (name)=>{
    const role = (DB.config.roles||[]).map(r=>r.name||r).find(r=>r && r !== ADMIN_ROLE);
    const now = new Date().toISOString();
    const m = {id: uid('USR'), name, email: name.toLowerCase().replace(/\W+/g, '.') + '@finowise.test', role,
      status: 'Active', designation: 'RM', department: 'Sales', team: 'Sales', parentUserId: DB.team[0].id,
      branch: DB.team[0].branch, scope: 'own', perms: {}, adminFlags: {}, employeeId: nextEmployeeId(),
      joinedAt: now, createdAt: now, documents: [], notes: []};
    DB.team.push(m); await save('team');
    const r = await syncMemberAccount(m, {});
    return {id: m.id, email: m.email, role, password: r.password, ok: r.ok, admin: me().name + ' — ' + roleOf(me())};
  }, name);
}

/* Sign in as somebody in a context of their own, with every API call held
   back a little — the slow server the flash was seen on. */
async function signInAs(t, who){
  const ctx = await t.page.context().browser().newContext();
  await ctx.route('**/api/**', async r => { await new Promise(z=>setTimeout(z, 120)); r.continue(); });
  await ctx.addInitScript(WATCH);
  const p = await ctx.newPage();
  await p.goto(t.url('/login'), {waitUntil: 'domcontentloaded'});
  await p.fill('#email', who.email);
  await p.fill('#password', who.password);
  await Promise.all([p.waitForNavigation({waitUntil: 'domcontentloaded'}), p.click('button[type=submit]')]);
  /* A new account's password was issued, so the first thing asked is to
     choose their own (password-management covers that page). */
  if(new URL(p.url()).pathname === '/set-password'){
    /* (26-12-2026) a first sign-in opens the Employee Onboarding form; this suite is about something else, so it is put off (Later) */
    await p.addInitScript(() => { window._onbLater = true; });
    await p.fill('#password', 'Chosen#Pass1'); await p.fill('#confirm', 'Chosen#Pass1');
    await Promise.all([p.waitForNavigation({waitUntil: 'domcontentloaded'}), p.click('button[type=submit]')]);
  }
  return {ctx, p};
}

suite(async t => {
  await t.home();
  let member, adminLabel;

  await t.step('an RM with a sign-in of their own', async () => {
    member = await makeMember(t, 'Ravi Member');
    if(!member.ok || !member.password) throw new Error('the account was not created: ' + JSON.stringify(member));
    adminLabel = member.admin;
    return member.email + ' as ' + member.role + '; the Admin is ' + adminLabel;
  });

  await t.step('signing in, the top bar only ever shows the RM — never the Admin', async () => {
    const {ctx, p} = await signInAs(t, member);
    await p.waitForFunction(() => window._shown.length && /Ravi Member/.test(window._shown[window._shown.length-1]),
      null, {timeout: 60000, polling: 100});
    await p.waitForTimeout(1500);       // the writes after the first draw land too
    const shown = await p.evaluate(() => window._shown);
    await ctx.close();
    const wrong = shown.filter(s => !/Ravi Member/.test(s));
    if(wrong.length) throw new Error('the screen showed ' + JSON.stringify(wrong) + ' before the RM: ' + JSON.stringify(shown));
    return 'shown: ' + shown.join(' → ');
  });

  await t.step('an account with no team member is told so, and is not let in as the Admin', async () => {
    const lost = await makeMember(t, 'Gone Member');
    await t.eval(async (id)=>{ DB.team = DB.team.filter(m=>m.id !== id); await save('team'); }, lost.id);
    const {ctx, p} = await signInAs(t, lost);
    await p.waitForFunction(() => /not linked to a team member/.test(document.body.innerText),
      null, {timeout: 60000, polling: 100}).catch(()=>{});
    await p.waitForTimeout(800);
    const r = await p.evaluate(() => ({text: document.body.innerText, shown: window._shown,
      signOut: !!document.querySelector('button[onclick="signOut()"]'), blocks: UNLINKED_SIGNIN_BLOCKS,
      banner: (document.getElementById('unlinkedBanner') || {}).textContent || ''}));
    await ctx.close();
    /* TEST copy: blocking is switched off (UNLINKED_SIGNIN_BLOCKS); the page opens with
       the red "not linked" banner instead — signin-member.js covers that in full. */
    if(!r.blocks){
      if(!/not linked to a team member/.test(r.banner)) throw new Error('no "not linked" banner: ' + r.text.slice(0, 200));
      return 'blocking off on this copy: the red "not linked" banner is shown';
    }
    if(r.shown.length) throw new Error('the app was drawn as ' + JSON.stringify(r.shown));
    if(!/not linked to a team member/.test(r.text)) throw new Error('no explanation on the page: ' + r.text.slice(0, 200));
    if(!r.signOut) throw new Error('no way to sign out');
    return 'told it is not linked, with a Sign out button';
  });

  await t.step('the admin account with no team member of its own still opens as the Admin', async () => {
    await t.home();
    const label = await t.eval(() => document.querySelector('.topnav-user-name span').textContent.trim());
    if(label !== adminLabel) throw new Error('the admin opened as ' + label);
    return label;
  });
});
