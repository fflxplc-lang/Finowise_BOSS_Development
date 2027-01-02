/* KYC in the top bar, beside Markets (28-12-2026): opens the UTI MF Digital KYC page in a new tab. */
const {suite} = require('../lib/harness');

suite(async t => {
  await t.home();
  await t.step('KYC sits right after Markets and links to the Digital KYC page in a new tab', async () => {
    const r = await t.eval(() => {
      const k = document.getElementById('kycTopBtn'), m = document.getElementById('mktTopBtn');
      return k && {href: k.href, target: k.target, rel: k.rel, text: k.textContent.trim(), afterMarkets: !!m && m.nextElementSibling === k,
        visible: k.getBoundingClientRect().width > 0};
    });
    if(!r || r.href !== 'https://www.utimf.com/investor-services/digital-kyc?id=Freedomlifex' || r.target !== '_blank' || !/noopener/.test(r.rel)
      || !/KYC/.test(r.text) || !r.afterMarkets || !r.visible) throw new Error(JSON.stringify(r));
    await t.page.screenshot({path: process.env.KYC_SHOT || '/dev/null', clip: {x: 700, y: 0, width: 740, height: 60}}).catch(()=>{});
    return r.text + ' → ' + r.href;
  });
});
