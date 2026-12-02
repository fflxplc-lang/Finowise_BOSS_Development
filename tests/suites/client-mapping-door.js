/* "THIS CLIENT IS NOT MAPPED TO YOU" ON A CLIENT THAT IS.

   A client is mapped to its RM, and — carried over from the lead when it
   converted — to a Relationship Member and an Operations Member. The
   door looked at the RM alone, so either of the other two was refused
   their own client. And a branch-scoped person was refused a client of
   theirs sitting in another branch. Every one of them opens now, the
   client list shows it, and somebody mapped by none of them still does
   not get in. */
const {suite} = require('../lib/harness');

suite(async t => {
  await t.step('signed in as a non-admin, own scope', async () => {
    const r = await t.eval(async () => {
      window._doorWas = {cu: currentUser};
      const mk = (id, scope, branch) => ({id, name: id, email: id.toLowerCase() + '@example.com', role: defaultRole(), status: 'Active',
        scope, branch, documents: [], notes: [], perms: JSON.parse(JSON.stringify(me().perms || {})), adminFlags: {}});
      DB.team = DB.team.filter(x => !/^USR-ZZDOOR/.test(x.id)).concat([mk('USR-ZZDOOR1', 'own', 'Varanasi'), mk('USR-ZZDOOR2', 'branch', 'Varanasi')]);
      MODULES.forEach(m => { DB.team.slice(-2).forEach(u => { u.perms[m] = Object.assign({}, u.perms[m] || {}, {view: true}); }); });
      DB.clients = DB.clients.filter(c => !/^ZZDOOR-/.test(c.id)).concat([
        {id: 'ZZDOOR-RM', cmsName: 'ZZ by RM', rmName: 'USR-ZZDOOR1', branch: 'Delhi'},
        {id: 'ZZDOOR-REL', cmsName: 'ZZ by relationship', rmName: 'USR-OTHER', relationshipMember: 'USR-ZZDOOR1', branch: 'Delhi'},
        {id: 'ZZDOOR-OPS', cmsName: 'ZZ by operations', rmName: 'USR-OTHER', operationsMember: 'USR-ZZDOOR1', branch: 'Delhi'},
        {id: 'ZZDOOR-NOT', cmsName: 'ZZ not mine', rmName: 'USR-OTHER', branch: 'Delhi'},
        {id: 'ZZDOOR-B2', cmsName: 'ZZ branch two own', rmName: 'USR-ZZDOOR2', branch: 'Delhi'}]);
      return true;
    });
    return 'two members, five clients';
  });

  await t.step('RM, Relationship Member and Operations Member all open the client; nobody else does', async () => {
    const r = await t.eval(() => {
      const was = currentUser; currentUser = 'USR-ZZDOOR1';
      const out = {};
      ['RM','REL','OPS','NOT'].forEach(k => { out[k] = recordOpenToMe('CMS', 'ZZDOOR-' + k); });
      out.list = visibleRecords(DB.clients, clientOwners, c => c.branch).filter(c => /^ZZDOOR-/.test(c.id)).map(c => c.id).sort().join(',');
      out.page = /not mapped to you/.test(viewClientDetail('ZZDOOR-REL'));
      currentUser = was;
      return out;
    });
    if(!r.RM || !r.REL || !r.OPS || r.NOT) throw new Error(JSON.stringify(r));
    if(r.list !== 'ZZDOOR-OPS,ZZDOOR-REL,ZZDOOR-RM' || r.page) throw new Error(JSON.stringify(r));
    return 'RM ✓ · Relationship ✓ · Operations ✓ · unmapped ✗ — and the list shows the same three';
  });

  await t.step('a branch-scoped person opens their own client in another branch', async () => {
    const r = await t.eval(() => {
      const was = currentUser; currentUser = 'USR-ZZDOOR2';
      const own = recordOpenToMe('CMS', 'ZZDOOR-B2'), other = recordOpenToMe('CMS', 'ZZDOOR-NOT');
      currentUser = was;
      return {own, other};
    });
    if(!r.own || r.other) throw new Error(JSON.stringify(r));
    return 'own client in Delhi opens for a Varanasi branch member; somebody else’s Delhi client does not';
  });
});
