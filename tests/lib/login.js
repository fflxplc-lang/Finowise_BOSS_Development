/* SIGN IN THROUGH /login AS A MEMBER, IN A PAGE OF ITS OWN.

   An account made with a password somebody else issued is sent to
   /set-password at its first sign-in (FINOWISE_BOSS, must_change): nothing
   else opens until the person chooses their own. This signs in with the
   issued password, chooses one the first time it is asked (the issued one
   with "#Own" after it), and from then on signs that account in with the
   one chosen — so a suite can sign the same person in as often as it likes. */
const chosen = new Map();

module.exports = async function login(page, base, email, issued){
  const key = String(email).toLowerCase();
  await page.goto(base + '/login', {waitUntil: 'domcontentloaded'});
  await page.fill('#email', email); await page.fill('#password', chosen.get(key) || issued);
  await Promise.all([page.waitForNavigation({waitUntil: 'domcontentloaded'}), page.click('button[type=submit]')]);
  if(new URL(page.url()).pathname === '/set-password'){
    const own = issued + '#Own';
    await page.fill('#password', own); await page.fill('#confirm', own);
    await Promise.all([page.waitForNavigation({waitUntil: 'domcontentloaded'}), page.click('button[type=submit]')]);
    chosen.set(key, own);
  }
};
