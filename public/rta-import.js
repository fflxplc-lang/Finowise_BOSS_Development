/* =====================================================================
   RTA FILES — CAMS AND KFINTECH (11-12-2026)

   Setup › Platform Import Mapping › RTA files. The registrars' own mutual
   fund files, for the firm's two distribution entities, each kept apart:

                      CAMS                 KFintech
     Finowise         AUM file · SIP file  AUM file · SIP file
     Freedom LifeX    AUM file · SIP file  AUM file · SIP file

   WHAT IS READ. Whatever layout the registrar sent, by its column names:
   CAMS mailback reports (the WBR valuation / folio balance and the
   SIP · STP · SWP registration reports) and KFintech's (MFSD valuation /
   AUM and SIP registration reports), as .dbf, .xls, .xlsx, .csv or a
   delimited .txt (comma, tab, pipe or tilde). Each column is recognised
   by its name (RTA_COLS), so CLOS_BAL, "Balance Units" and "Unit Balance"
   are all units; the file itself is told apart — CAMS or KFintech by the
   names only that registrar uses, AUM or SIP by what the columns hold.
   A transaction feed (CAMS WBR2, KFintech transaction report) is
   recognised and refused with the reason: holdings cannot be worked out
   from a slice of transactions.

   WHERE IT GOES. AUM rows are holdings and SIP rows SIP registrations,
   through the same upload every platform file uses (maCreateUpload in
   multi-asset.js): matched to BOSS clients by PAN, then name; versioned;
   the newest of each folio + scheme counted; written through to the
   client's Portfolio tab, the Main Dashboard's Live AUM and Live SIP, the
   Review Report and RIA AI. A SIP file chosen under AUM (or the other way
   round) is filed where its rows belong, and says so.

   KEPT APART. Finowise's rows are uploaded under the Finowise platform and
   Freedom LifeX's under Freedomlifex, and each upload carries its
   registrar, so versions never cross. Where the firm has entered each
   entity's ARN codes, a row whose broker code is the other entity's is
   refused, and a file that is wholly the other entity's is refused with
   the reason.

   CHECKED. Every row is validated (folio, scheme, units or value, SIP
   amount, dates, PAN), duplicates in the file are reported and left out,
   a zero balance closes the folio, and nothing that fails is written:
   the error report lists each refused row with its reason and the row as
   it was in the file, here and in Import Management's history.
   ===================================================================== */

const RTA_ENTITIES = [
  {id: 'finowise', label: 'Finowise', platform: 'Finowise'},
  {id: 'freedomlifex', label: 'Freedom LifeX', platform: 'Freedomlifex'},
];
const RTA_SOURCES = [{id: 'cams', label: 'CAMS'}, {id: 'kfin', label: 'KFintech'}];
const RTA_KINDS = [{id: 'aum', label: 'AUM', what: 'holdings (folio balances and valuation)'}, {id: 'sip', label: 'SIP', what: 'SIP registrations'}];
const RTA_MAX_BYTES = 30 * 1024 * 1024;
const RTA_CHUNK = 15000;      // rows per saved upload: one write must stay well inside the server's limit

const RTA = {picked: {}, busy: false, msg: '', fullBook: false, snapDate: '', createClients: true, overwrite: false, rm: '', result: null};

/* ---- the column names each registrar uses -------------------------------
   Compared with every character but letters and digits taken out, so
   "CLOS_BAL", "Clos Bal" and "clos-bal" are one name. */
/* Within a field the names are in order of preference: where a file has two of them (KFintech's
   MFSD243 has "Scheme", a two-letter code, and "Scheme Name"), the earlier name wins, and a column
   that is empty all the way down (KFintech's "Broker Code" beside a filled "Agent Code") gives way
   to the next one that has values. Checked against real CAMS (R4, R9, R49) and KFintech (MFSD201,
   203, 211, 243) files, 11-12-2026. */
const RTA_COLS = {
  folio:      ['foliono', 'foliochk', 'folionumber', 'folio', 'folionum', 'accountnumber', 'accountno', 'investorfolio', 'foliocode'],
  scheme:     ['schemename', 'schname', 'funddescription', 'schemedescription', 'schemedesc', 'funddesc', 'fundname', 'scheme', 'prodname',
               'productname', 'schemenm', 'plandescription'],
  schemeCode: ['prodcode', 'productcode', 'product', 'schemecode', 'schcode', 'scode', 'rtaschemecode', 'rtacode', 'amcschemecode'],
  isin:       ['isin', 'schemeisin', 'isinno', 'isincode', 'isinnumber'],
  amc:        ['amccode', 'amc', 'amcname', 'fund', 'fundcode'],
  name:       ['invname', 'investorname', 'investor', 'nameofinvestor', 'firstholdername', 'holdername', 'clientname', 'applicantname',
               'name', 'invnm', 'investorfirstname', 'firstholder', 'unitholdername'],
  pan:        ['pan', 'panno', 'pannumber', 'pan1', 'panno1', 'itpanno', 'itpanno1', 'investorpan', 'firstholderpan', 'invpan', 'pancard', 'pan1no'],
  mobile:     ['mobileno', 'mobile', 'mobilenumber', 'mobilenum', 'invmobile', 'mobilephone', 'contactmobile'],
  email:      ['email', 'emailid', 'emailaddress', 'invemail', 'email1', 'emailid1'],
  dob:        ['invdob', 'dateofbirth', 'dob', 'investordob', 'birthdate', 'fhdob'],
  arn:        ['brokcode', 'brokercode', 'agentcode', 'arn', 'arncode', 'arnno', 'arnnumber', 'brokerarn', 'brokerarncode', 'distributorcode',
               'brokerid', 'agentarn', 'distributorarn', 'brokecode'],
  euin:       ['euin', 'euinno', 'euincode'],
  /* AUM */
  units:      ['closbal', 'closingbalance', 'closingunits', 'balanceunits', 'unitbalance', 'balunits', 'balance', 'unitbal', 'clbalunits',
               'currentunits', 'closingbal', 'unitsheld', 'totalunits', 'clsunits', 'closunits', 'unitholding', 'holdingunits', 'units'],
  nav:        ['nav', 'navvalue', 'lastnav', 'currentnav', 'closingnav', 'navrs', 'latestnav', 'navprice', 'rate'],
  navDate:    ['navdate', 'asondate', 'asondt', 'ason', 'valuationdate', 'valuedate', 'balancedate', 'asofdate', 'reportdate', 'repdate'],
  value:      ['rupeebal', 'aum', 'marketvalue', 'currentvalue', 'valuation', 'value', 'aumvalue', 'closingvalue', 'mktvalue', 'marketval',
               'currentval', 'valueinrs', 'curvalue', 'presentvalue', 'valuers', 'aumamount', 'closingaum', 'rupeebalance'],
  cost:       ['costvalue', 'invested', 'investedamount', 'investmentamount', 'purchasecost', 'costofinvestment', 'totalcost', 'amountinvested',
               'invamt', 'investment', 'cost', 'costamt', 'purchasevalue', 'invcost', 'totalinvestment', 'netinvestment'],
  /* SIP */
  amount:     ['autoamount', 'autoamoun', 'sipamount', 'amount', 'installmentamount', 'instalmentamount', 'instamount', 'amt', 'sipamt',
               'sipinstallmentamount', 'regnamount'],
  frequency:  ['periodicity', 'periodicit', 'frequency', 'sipfrequency', 'freq', 'frequencytype', 'periodicty', 'sipfreq'],
  sipDay:     ['periodday', 'sipday', 'debitday', 'deductionday', 'installmentday', 'sipdate', 'ecsday', 'sipdebitday'],
  start:      ['fromdate', 'startdate', 'sipstartdate', 'sipfromdate', 'firstinstallmentdate', 'commencementdate', 'sipstartdt'],
  end:        ['todate', 'enddate', 'sipenddate', 'siptodate', 'expirydate', 'sipenddt'],
  regDate:    ['regdate', 'registrationdate', 'regndate', 'sipregdate', 'sipregndate', 'registereddate', 'sipregistrationdate', 'regdt'],
  cease:      ['ceasedate', 'terminatedate', 'ceasedon', 'cancelleddate', 'terminateddate', 'terminationdate', 'stopdate', 'cancellationdate',
               'sipceasedate', 'ceaseddate', 'cancelldate'],
  status:     ['status', 'sipstatus', 'regnstatus', 'registrationstatus', 'currentstatus', 'regstatus'],
  regNo:      ['autotrno', 'ihno', 'sipregno', 'sipregnno', 'regnno', 'registrationno', 'registrationnumber', 'siprefno', 'sipno', 'regno',
               'uniqueregnno', 'sipregistrationno', 'sipid'],
  /* SIP, STP or SWP: CAMS's aut_trntyp (P / SO / R), KFintech's Trtype (SIP / ISIP / STP / SWP) */
  sysType:    ['auttrntyp', 'trtype', 'autotrntype', 'autotrntyp', 'systematictype', 'sysregtype', 'sipstpswp'],
  target:     ['targetscheme', 'toschemename', 'targetsch', 'targetschemename', 'toscheme', 'targetschemecode'],
  /* a transaction feed: names only a feed of transactions has (not "Transaction Date", which KFintech's AUM report carries too) */
  trxn:       ['trxntype', 'trxnno', 'transactionnumber', 'traddate', 'tradedate', 'transactionhead', 'postdate', 'purprice', 'usrtrxno',
               'trxnmode', 'trxnstat', 'transactionmode', 'transactionstatus', 'processdate', 'trxnnature', 'transactionid'],
};
/* Names only one registrar uses. */
const RTA_SIGN = {
  cams: ['prodcode', 'invname', 'brokcode', 'subbrok', 'closbal', 'rupeebal', 'auttrntyp', 'autoamoun', 'autoamount', 'autotrno', 'periodicit',
         'periodicity', 'periodday', 'foliono', 'foliochk', 'amccode', 'trxntype', 'traddate', 'usrtrxno', 'targetsch', 'asondate', 'schemetyp',
         'brokperc', 'trxnstat', 'sipregdate', 'ceasedate', 'reinvestf', 'reinvflag', 'repdate', 'schname', 'subtrxndesc', 'invdob', 'subarncode'],
  kfin: ['funddescription', 'productcode', 'agentcode', 'investorname', 'balanceunits', 'unitbalance', 'accountnumber', 'ihno', 'transactionhead',
         'folionumber', 'schemedescription', 'subbrokercode', 'sipregndate', 'sipregnno', 'plandescription', 'optiondescription', 'transactionnumber',
         'branchname', 'regndate', 'nameofinvestor', 'schemeisin', 'trtype', 'terminatedate', 'registrationdate', 'fundcode', 'pldgbank',
         'holdmode', 'regslno', 'sipmode'],
};
const RTA_FIELD_OF = (() => {
  const m = new Map();
  Object.keys(RTA_COLS).forEach(f => RTA_COLS[f].forEach(n => { if(!m.has(n)) m.set(n, f); }));
  return m;
})();
const rtaNorm = s => String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9]/g, '');

/* ---- entity and ARN codes ---------------------------------------------- */
function rtaCfg(){ return ((typeof DB !== 'undefined' && DB.config && DB.config.rtaEntities) || {}); }
function rtaArnKey(v){
  const s = String(v == null ? '' : v).toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^ARN/, '');
  return s.replace(/^0+(?=\d)/, '');
}
/* "ARN-12345, arn 67890; 13579" → ['ARN-12345', 'ARN-67890', 'ARN-13579']: "ARN" and its number stay together. */
function rtaSplitArns(v){
  return String(v == null ? '' : v).toUpperCase().replace(/\bARN[\s\-:]*(?=\d)/g, 'ARN-').split(/[,;\s]+/)
    .map(x => x.trim()).filter(x => x && x !== 'ARN').map(x => /^\d+$/.test(x) ? 'ARN-' + x : x);
}
function rtaArns(entityId){ return rtaArnKeysOf(rtaCfg()[entityId]); }
function rtaEntity(id){ return RTA_ENTITIES.find(e => e.id === id) || null; }
function rtaSource(id){ return RTA_SOURCES.find(s => s.id === id) || null; }
/* The platform an entity's rows are uploaded under: the Mutual Funds platform of that name (a renamed one
   is still found by its letters), so the entity's RTA rows sit with its other MF uploads. */
function rtaPlatformName(entityId){
  const e = rtaEntity(entityId);
  if(!e) return '';
  const want = rtaNorm(e.platform);
  const p = (typeof maPlatformsAll === 'function' ? maPlatformsAll() : []).find(x => x.product === 'MF' && rtaNorm(x.name) === want);
  return p ? p.name : e.platform;
}
function rtaCanSetUp(){ return typeof canAdmin === 'function' && canAdmin('manageModuleSettings'); }
async function rtaSaveArns(){
  if(!rtaCanSetUp()){ alert('Only someone who may manage module settings can change the ARN codes.'); return; }
  const before = rtaCfg();
  const next = {};
  RTA_ENTITIES.forEach(e => {
    const el = document.getElementById('rtaArn_' + e.id);
    const v = el ? String(el.value || '') : String((before[e.id] || {}).arns || '');
    next[e.id] = {arns: rtaSplitArns(v).join(', ')};
  });
  /* One ARN on both entities would let either entity's file through as the other's. */
  const a = new Set(rtaArnKeysOf(next.finowise)), clash = rtaArnKeysOf(next.freedomlifex).filter(x => a.has(x));
  if(clash.length){ alert('ARN ' + clash.join(', ') + ' is entered for both Finowise and Freedom LifeX. An ARN belongs to one entity.'); return; }
  DB.config.rtaEntities = next;
  await save('config');
  if(typeof logAudit === 'function') await logAudit('Settings', 'rtaEntities', 'RTA entity ARN codes saved', RTA_ENTITIES.map(e => ({field: e.label + ' ARN codes',
    oldValue: (before[e.id] || {}).arns || '', newValue: next[e.id].arns})));
  RTA.msg = 'ARN codes saved.';
  render();
}
function rtaArnKeysOf(e){ return rtaSplitArns((e || {}).arns).map(rtaArnKey).filter(Boolean); }

/* ---- reading the file into tables -------------------------------------- */
/* dBase / FoxPro (.dbf): CAMS mailback reports are sent this way. Field names
   are at most ten characters (CLOS_BAL, AUTO_AMOUN, PERIODICIT). */
function rtaDbf(buf){
  const u8 = new Uint8Array(buf);
  if(u8.length < 66) return null;
  const dv = new DataView(buf);
  const n = dv.getUint32(4, true), hlen = dv.getUint16(8, true), rlen = dv.getUint16(10, true);
  if(![0x02, 0x03, 0x04, 0x05, 0x30, 0x31, 0x32, 0x43, 0x63, 0x83, 0x8B, 0x8E, 0xCB, 0xF5, 0xFB].includes(u8[0])) return null;
  if(hlen < 65 || rlen < 2 || hlen > u8.length || hlen + n * rlen > u8.length + 1) return null;
  const fields = [];
  let width = 1;
  for(let p = 32; p + 32 <= hlen && u8[p] !== 0x0D; p += 32){
    let name = '';
    for(let i = 0; i < 11 && u8[p + i]; i++) name += String.fromCharCode(u8[p + i]);
    const type = String.fromCharCode(u8[p + 11]);
    const len = type === 'C' ? u8[p + 16] + (u8[p + 17] << 8) : u8[p + 16];
    fields.push({name: name.trim(), type, len});
    width += len;
  }
  if(!fields.length || width !== rlen) return null;
  let dec;
  try { dec = new TextDecoder('windows-1252'); } catch(e){ dec = new TextDecoder('utf-8'); }
  const rows = [fields.map(f => f.name)];
  for(let i = 0; i < n; i++){
    const off = hlen + i * rlen;
    if(off + rlen > u8.length) break;
    if(u8[off] === 0x2A) continue;                 // a deleted record
    let pos = off + 1;
    const row = fields.map(f => {
      const raw = u8.subarray(pos, pos + f.len); pos += f.len;
      if(f.type === 'C' || f.type === 'N' || f.type === 'F' || f.type === 'D' || f.type === 'L') {
        const s = dec.decode(raw).replace(/\0/g, '').trim();
        if(f.type === 'D') return /^\d{8}$/.test(s) ? s.slice(0, 4) + '-' + s.slice(4, 6) + '-' + s.slice(6, 8) : '';
        if(f.type === 'L') return /^[TtYy]$/.test(s) ? 'Y' : /^[FfNn]$/.test(s) ? 'N' : '';
        return s;
      }
      if(f.type === 'I' && f.len === 4) return String(new DataView(raw.buffer, raw.byteOffset, 4).getInt32(0, true));
      if(f.type === 'B' && f.len === 8) return String(new DataView(raw.buffer, raw.byteOffset, 8).getFloat64(0, true));
      return dec.decode(raw).replace(/\0/g, '').trim();
    });
    if(row.some(x => x !== '')) rows.push(row);
  }
  return {name: 'DBF', rows};
}
async function rtaTables(file, password){
  const name = String(file.name || '');
  if(/\.(zip|rar|7z)$/i.test(name)) throw new Error('This is a compressed (.zip) mailback. Unzip it first (with the password the registrar sent) and upload the file inside.');
  if(!file.size) throw new Error('The file is empty.');
  if(file.size > RTA_MAX_BYTES) throw new Error('Files must be ' + (RTA_MAX_BYTES / 1024 / 1024) + ' MB or smaller.');
  let buffer = await file.arrayBuffer();
  const keep = buffer;
  if(/\.dbf$/i.test(name) || ([0x03, 0x30, 0x83, 0xF5, 0x8B].includes(new Uint8Array(buffer)[0]) && !/\.(xlsx?|csv|txt)$/i.test(name))){
    const t = rtaDbf(buffer);
    if(t) return {buffer: keep, format: 'dbf', tables: [t]};
    if(/\.dbf$/i.test(name)) throw new Error('BOSS could not read this .dbf file. Open it in Excel and save it as .xlsx or .csv, then upload that.');
  }
  if(/\.pdf$/i.test(name)) throw new Error('RTA files are read from Excel, CSV, text or DBF. A PDF statement goes in the Upload files tab instead.');
  let f = file;
  if(/\.(xlsx|xls|xlsm)$/i.test(name) && typeof officeEncryption === 'function' && officeEncryption(buffer)){
    if(!password) throw new Error('This Excel file is locked with a password. Enter it under File password and upload again.');
    let plain;
    try { plain = await officeDecrypt(buffer, password); }
    catch(e){ throw new Error(e && e.wrongPassword ? 'The password for this Excel file is incorrect.' : 'BOSS could not open this locked Excel file.'); }
    f = new File([plain], name.replace(/\.xls$/i, '.xlsx'));
    buffer = plain;
  }
  /* A text file delimited by ~ (KFintech sends some this way) is split on it. */
  if(/\.(txt|csv|dat)$/i.test(name)){
    const text = new TextDecoder('utf-8').decode(buffer);
    const first = (text.split(/\r?\n/).find(l => l.trim()) || '');
    const count = ch => first.split(ch).length - 1;
    const delim = ['~', '|', '\t', ',', ';'].sort((a, b) => count(b) - count(a))[0];
    if(count(delim) > 0) return {buffer: keep, format: 'text', tables: [{name: 'Sheet1', rows: parseDelimited(text, delim)}]};
  }
  const wb = await workbookSheets(f);
  return {buffer: keep, format: wb.kind || 'xlsx', tables: (wb.sheets || []).map(s => ({name: s.name, rows: s.rows || []}))};
}

/* ---- which table, which header row, which registrar, which report ------ */
/* Each field's column: the most preferred of its names that has values in the rows under it. */
function rtaHeaderMap(row, body){
  const cand = {};
  (row || []).forEach((cell, i) => {
    const k = rtaNorm(cell), f = RTA_FIELD_OF.get(k);
    if(f) (cand[f] = cand[f] || []).push({i, rank: RTA_COLS[f].indexOf(k)});
  });
  const sample = (body || []).slice(0, 400);
  const filled = i => sample.some(r => r && r[i] !== null && r[i] !== undefined && String(r[i]).trim() !== '');
  const map = {};
  Object.keys(cand).forEach(f => {
    const list = cand[f].sort((x, y) => x.rank - y.rank || x.i - y.i);
    map[f] = (list.find(c => filled(c.i)) || list[0]).i;
  });
  return map;
}
function rtaFind(tables){
  let best = null;
  tables.forEach(t => {
    const rows = t.rows || [];
    for(let i = 0; i < Math.min(rows.length, 40); i++){
      const map = rtaHeaderMap(rows[i], rows.slice(i + 1));
      const n = Object.keys(map).length;
      if(n < 3 || (map.folio === undefined && map.scheme === undefined && map.schemeCode === undefined)) continue;
      if(!best || n > best.n) best = {table: t, at: i, map, n, heads: (rows[i] || []).map(x => String(x == null ? '' : x).trim())};
    }
  });
  return best;
}
function rtaWhichRta(heads, fileName){
  const names = new Set(heads.map(rtaNorm));
  const score = {cams: 0, kfin: 0};
  Object.keys(RTA_SIGN).forEach(k => RTA_SIGN[k].forEach(n => { if(names.has(n)) score[k]++; }));
  if(/wbr\d/i.test(fileName || '') || /\bcams\b/i.test(fileName || '')) score.cams += 3;
  if(/mfsd\d/i.test(fileName || '') || /k\s*fin|karvy/i.test(fileName || '')) score.kfin += 3;
  if(score.cams >= 2 && score.cams > score.kfin) return {id: 'cams', score};
  if(score.kfin >= 2 && score.kfin > score.cams) return {id: 'kfin', score};
  return {id: '', score};
}
/* txn: two or more names only a transaction feed has (CAMS WBR2, KFintech MFSD201) — it carries units
   and amounts too, so this is decided first. aum: a balance or value. sip: an amount with SIP dates,
   a registration number, a frequency or a SIP / STP / SWP type. details: an investor master (KFintech
   MFSD211) — folio and investor with their details, and no money. */
function rtaWhichKind(map, heads){
  const has = f => map[f] !== undefined;
  if(rtaTrxnCount(heads || []) >= 2) return 'txn';
  if(has('units') || has('value')) return 'aum';
  if(has('amount') && (has('frequency') || has('start') || has('regNo') || has('sysType') || has('sipDay') || has('regDate'))) return 'sip';
  if(has('folio') && (has('name') || has('pan')) && (has('dob') || has('mobile') || has('email') || has('pan'))) return 'details';
  return '';
}
function rtaTrxnCount(heads){ const s = new Set(heads.map(rtaNorm)); return RTA_COLS.trxn.filter(n => s.has(n)).length; }

/* ---- cell values -------------------------------------------------------- */
function rtaNum(v){
  if(v === null || v === undefined) return null;
  if(typeof v === 'number') return isFinite(v) ? v : null;
  let s = String(v).trim();
  if(!s || /^[-–—]+$/.test(s) || /^n\.?a\.?$/i.test(s)) return null;
  const neg = /^\(.*\)$/.test(s) || /-\s*$/.test(s);
  s = s.replace(/[₹,\s]|rs\.?|inr/gi, '').replace(/[()]/g, '').replace(/-$/, '');
  if(!/^-?\d*\.?\d+(e-?\d+)?$/i.test(s)) return null;
  const n = Number(s);
  return isFinite(n) ? (neg ? -Math.abs(n) : n) : null;
}
/* Dates: a column is read one way throughout. Where any value in it has a first part above 12 it is
   day-first; where any has a second part above 12 it is month-first (CAMS's text files write
   MM/DD/YYYY); otherwise day-first, as Indian reports are. */
function rtaDateOrder(rows, col){
  if(col === undefined) return 'dmy';
  let dmy = 0, mdy = 0;
  for(const r of rows){
    const m = /^(\d{1,2})[\/\-.](\d{1,2})[\/\-.]\d{2,4}/.exec(String(r[col] == null ? '' : r[col]).trim());
    if(!m) continue;
    if(Number(m[1]) > 12) dmy++;
    if(Number(m[2]) > 12) mdy++;
  }
  return mdy > dmy ? 'mdy' : 'dmy';
}
function rtaDate(v, order){
  if(v === null || v === undefined || v === '') return '';
  if(v instanceof Date && !isNaN(v)) return v.toISOString().slice(0, 10);
  const s = String(v).trim();
  if(!s || /^[-–—0]+$/.test(s)) return '';
  if(/^\d{8}$/.test(s)) return s.slice(0, 4) + '-' + s.slice(4, 6) + '-' + s.slice(6, 8);
  if(/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const m = /^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})/.exec(s);
  if(m){
    let [, a, b, y] = m;
    if(y.length === 2) y = (Number(y) > 70 ? '19' : '20') + y;
    let d = a, mo = b;
    if(order === 'mdy'){ d = b; mo = a; }
    if(Number(mo) > 12 && Number(d) <= 12){ const t = d; d = mo; mo = t; }
    if(Number(mo) < 1 || Number(mo) > 12 || Number(d) < 1 || Number(d) > 31) return null;
    return y + '-' + String(mo).padStart(2, '0') + '-' + String(d).padStart(2, '0');
  }
  const r = typeof impDate === 'function' ? impDate(s) : null;
  return r === '' ? '' : (r || null);
}
/* CAMS writes the frequency as a code (R49 periodicity): OM once a month, OW once a week, D daily,
   Q quarterly and so on. KFintech writes the word. */
const RTA_FREQ_CODES = {OM: 'Monthly', M: 'Monthly', MZ: 'Monthly', OW: 'Weekly', W: 'Weekly', WZ: 'Weekly', D: 'Daily', DZ: 'Daily', BD: 'Daily',
  OF: 'Fortnightly', F: 'Fortnightly', FZ: 'Fortnightly', Q: 'Quarterly', OQ: 'Quarterly', QZ: 'Quarterly', H: 'Half Yearly', OH: 'Half Yearly',
  HY: 'Half Yearly', Y: 'Yearly', OY: 'Yearly', A: 'Yearly', YZ: 'Yearly'};
function rtaFreq(v){
  const s = String(v == null ? '' : v).trim();
  return RTA_FREQ_CODES[s.toUpperCase()] || s;
}
const rtaKindLabel = k => k === 'details' ? 'Client details' : String(k || '').toUpperCase();
const rtaText = v => (v === null || v === undefined) ? '' : String(v).replace(/\s+/g, ' ').trim();
const rtaFolio = v => rtaText(v).replace(/^'+/, '').replace(/\.0+$/, '');

/* ---- reading the rows --------------------------------------------------- */
/* Returns {kind, rows, errors, dups, zero, other, notes, asOf} for one file. */
function rtaRead(found, kind, rta, entityId){
  const T = found.table.rows, M = found.map, heads = found.heads;
  const body = T.slice(found.at + 1);
  const cell = (r, f) => M[f] === undefined ? '' : r[M[f]];
  const orders = {};
  ['navDate', 'start', 'end', 'regDate', 'cease', 'dob'].forEach(f => { orders[f] = rtaDateOrder(body, M[f]); });
  const mine = new Set(rtaArns(entityId));
  const otherEntity = RTA_ENTITIES.find(e => e.id !== entityId);
  const theirs = new Set(rtaArns(otherEntity.id));
  const out = {kind, rows: [], errors: [], dups: [], zero: [], other: [], notes: [], skippedSys: 0, asOf: ''};
  const seen = new Map();
  const today = typeof maToday === 'function' ? maToday() : new Date().toISOString().slice(0, 10);
  const fail = (n, raw, why, verdict) => out.errors.push({n, verdict: verdict || 'Refused', why, cells: raw.map(x => x == null ? '' : x)});
  body.forEach((raw, i) => {
    const n = found.at + i + 2;   // the row's number as a spreadsheet shows it
    if(!raw || !raw.some(x => rtaText(x) !== '')) return;
    const folio = rtaFolio(cell(raw, 'folio'));
    const scheme = rtaText(cell(raw, 'scheme'));
    const code = rtaText(cell(raw, 'schemeCode'));
    const isinRaw = rtaText(cell(raw, 'isin')).toUpperCase();
    /* A total or a note line under the table. */
    if(!folio && /total|grand|note|disclaimer|end of report|^\*+/i.test(rtaText(raw.find(x => rtaText(x)) || ''))) return;
    const name = rtaText(cell(raw, 'name'));
    const panRaw = rtaText(cell(raw, 'pan')).toUpperCase().replace(/\s+/g, '');
    const pan = typeof maPanOf === 'function' ? maPanOf(panRaw) : (/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(panRaw) ? panRaw : null);
    const arn = rtaText(cell(raw, 'arn'));
    const arnK = rtaArnKey(arn);
    const why = [];
    if(!folio) why.push('No folio number');
    if(!scheme && !code && kind !== 'details') why.push('No scheme name or code');
    if(!name && !pan) why.push('No investor name or PAN');
    if(panRaw && !pan) why.push('PAN "' + panRaw + '" is not a valid PAN');   // reported; the row is still read by name
    const isin = /^IN[A-Z0-9]{10}$/.test(isinRaw) ? isinRaw : '';
    if(arnK){
      if(theirs.has(arnK)){ out.other.push({n, why: 'Broker code ' + arn + ' is ' + otherEntity.label + '’s', cells: raw}); return; }
      if(mine.size && !mine.has(arnK)){ fail(n, raw, 'Broker code ' + arn + ' is not one of ' + rtaEntity(entityId).label + '’s ARN codes', 'Other ARN'); return; }
    }
    const pick = (f) => cell(raw, f);
    const dob = rtaDate(pick('dob'), orders.dob) || null;
    if(kind === 'details'){
      /* An investor master: one client per PAN (or name), the details filled from every folio of theirs. */
      const hard = why.filter(w => !/is not a valid PAN/.test(w));
      if(hard.length){ fail(n, raw, why.join('; ')); return; }
      const key = pan || 'n|' + rtaNorm(name);
      const prev = seen.get(key);
      const rec = prev ? prev.rec : {client_name: name, pan: pan || null};
      [['mobile', rtaText(pick('mobile'))], ['email', rtaText(pick('email'))], ['dob', dob]].forEach(([f, v]) => { if(v && !rec[f]) rec[f] = v; });
      if(!prev){ seen.set(key, {n, raw, rec}); out.rows.push(rec); }
      return;
    }
    if(kind === 'aum'){
      let units = rtaNum(pick('units')), nav = rtaNum(pick('nav')), value = rtaNum(pick('value')), cost = rtaNum(pick('cost'));
      /* KFintech's AUM report (MFSD203) values the book "To Date"; its Report Date is the day it was run. */
      const toDate = M.end !== undefined && rtaNorm(heads[M.end]) === 'todate';
      const asOf = toDate ? rtaDate(pick('end'), orders.end) : rtaDate(pick('navDate'), orders.navDate);
      if(units === null && value === null) why.push('No units or value');
      if((units !== null && units < 0) || (value !== null && value < 0)) why.push('A negative balance');
      if(asOf === null) why.push('The valuation date "' + rtaText(pick(toDate ? 'end' : 'navDate')) + '" is not a date');
      const hard = why.filter(w => !/is not a valid PAN/.test(w));
      if(hard.length){ fail(n, raw, why.join('; ')); return; }
      if(value === null && units !== null && nav !== null) value = Math.round(units * nav * 100) / 100;
      if(nav === null && units && value !== null) nav = Math.round(value / units * 10000) / 10000;
      const rec = {client_name: name, pan: pan || null, mobile: rtaText(pick('mobile')) || null, email: rtaText(pick('email')) || null, dob,
        security_name: scheme || code, isin: isin || null, identifier: folio, quantity: units, current_price: nav, current_value: value,
        invested: cost, gain_loss: cost !== null && value !== null ? Math.round((value - cost) * 100) / 100 : null,
        return_pct: cost ? Math.round((value - cost) / cost * 10000) / 100 : null, as_of: asOf || null, category: 'Mutual Fund',
        src: {rta: rtaSource(rta).label, entity: rtaEntity(entityId).label, arn: arn || undefined, code: code || undefined,
          amc: rtaText(pick('amc')) || undefined, euin: rtaText(pick('euin')) || undefined, row: n}};
      rec.asset_class = typeof MaExtract !== 'undefined' ? MaExtract.inferAssetClass(rec.security_name, rec.isin, '', 'Mutual Fund') : 'Mutual Fund';
      if(asOf && (!out.asOf || asOf > out.asOf)) out.asOf = asOf;
      const key = rtaNorm(folio) + '|' + (isin || rtaNorm(code) || (typeof maSchemeKey === 'function' ? maSchemeKey(scheme) : rtaNorm(scheme)));
      const zero = (units !== null ? Math.abs(units) < 0.0005 : value === 0);
      const prev = seen.get(key);
      if(prev){
        const same = prev.rec.quantity === rec.quantity && prev.rec.current_value === rec.current_value && prev.rec.as_of === rec.as_of;
        if(same){ out.dups.push({n, why: 'The same folio, scheme and balance as row ' + prev.n, cells: raw}); return; }
        if(rec.as_of && prev.rec.as_of && rec.as_of !== prev.rec.as_of){
          /* Two dates for one folio and scheme: the later balance is the one that stands. */
          const older = rec.as_of < prev.rec.as_of ? {n, raw} : {n: prev.n, raw: prev.raw};
          out.dups.push({n: older.n, why: 'An older balance (' + (older.n === n ? rec.as_of : prev.rec.as_of) + ') of the folio and scheme on row ' + (older.n === n ? prev.n : n), cells: older.raw});
          if(older.n === n) return;
          const at = out.rows.indexOf(prev.rec), zi = out.zero.indexOf(prev.rec);
          if(at >= 0) out.rows.splice(at, 1);
          if(zi >= 0) out.zero.splice(zi, 1);
        } else {
          /* The same date: lots of one folio and scheme (an ELSS with lock-ins) — added together. */
          ['quantity', 'current_value', 'invested'].forEach(f => { if(rec[f] !== null) prev.rec[f] = Math.round(((prev.rec[f] || 0) + rec[f]) * 10000) / 10000; });
          if(prev.rec.invested !== null && prev.rec.current_value !== null) prev.rec.gain_loss = Math.round((prev.rec.current_value - prev.rec.invested) * 100) / 100;
          prev.rec.return_pct = prev.rec.invested ? Math.round((prev.rec.current_value - prev.rec.invested) / prev.rec.invested * 10000) / 100 : null;
          prev.merged = (prev.merged || 1) + 1;
          return;
        }
      }
      seen.set(key, {n, raw, rec});
      (zero ? out.zero : out.rows).push(rec);
      return;
    }
    /* SIP */
    const sys = rtaText(pick('sysType'));
    if(sys && !/sip|systematic\s*invest|^s$|^p$|purchase/i.test(sys)){ out.skippedSys++; return; }
    const amount = rtaNum(pick('amount'));
    const start = rtaDate(pick('start'), orders.start), end = rtaDate(pick('end'), orders.end);
    const reg = rtaDate(pick('regDate'), orders.regDate), cease = rtaDate(pick('cease'), orders.cease);
    if(amount === null) why.push('No SIP amount');
    else if(amount <= 0) why.push('The SIP amount is not above zero');
    [['start', start], ['end', end], ['regDate', reg], ['cease', cease]].forEach(([f, d]) => {
      if(d === null) why.push('"' + rtaText(pick(f)) + '" is not a date');
    });
    if(start && end && end < start) why.push('The end date is before the start date');
    const hard = why.filter(w => !/is not a valid PAN/.test(w));
    if(hard.length){ fail(n, raw, why.join('; ')); return; }
    let status = rtaText(pick('status'));
    if(cease && cease <= today) status = 'Ceased ' + (typeof fmtDate === 'function' ? fmtDate(cease) : cease);
    let day = rtaNum(pick('sipDay'));
    if(day === null && start) day = Number(start.slice(8, 10));
    const rec = {client_name: name, pan: pan || null, mobile: rtaText(pick('mobile')) || null, email: rtaText(pick('email')) || null,
      security_name: scheme || code, isin: isin || null, identifier: folio, sip_amount: amount, frequency: rtaFreq(pick('frequency')), dob,
      sip_day: day, start_date: start || reg || null, end_date: end || null, status: status || null, as_of: null};
    if(typeof MaExtract !== 'undefined') MaExtract.completeSip(rec);
    if(cease && cease <= today) rec.live = false;
    rec.src = {rta: rtaSource(rta).label, entity: rtaEntity(entityId).label, arn: arn || undefined, code: code || undefined,
      regNo: rtaText(pick('regNo')) || undefined, regDate: reg || undefined, cease: cease || undefined,
      target: rtaText(pick('target')) || undefined, row: n};
    const regNo = rtaNorm(pick('regNo'));
    const key = regNo ? 'r|' + regNo + '|' + rtaNorm(folio) : rtaNorm(folio) + '|' + (isin || rtaNorm(code) || rtaNorm(scheme)) + '|' + (rec.start_date || '') + '|' + amount + '|' + (rec.sip_day || '');
    const prev = seen.get(key);
    if(prev){ out.dups.push({n, why: 'The same SIP as row ' + prev.n + (regNo ? ' (registration ' + rtaText(pick('regNo')) + ')' : ''), cells: raw}); return; }
    seen.set(key, {n, raw, rec});
    out.rows.push(rec);
  });
  if(out.skippedSys) out.notes.push(out.skippedSys + ' STP / SWP registration' + (out.skippedSys === 1 ? '' : 's') + ' left out (they go in the SWP / STP tab)');
  const merged = Array.from(seen.values()).filter(x => x.merged).length;
  if(merged) out.notes.push(merged + ' folio' + (merged === 1 ? '' : 's') + ' held in more than one line (lots) added together');
  out.headers = heads;
  return out;
}

/* ---- closing what is no longer held ------------------------------------ */
/* A zero balance closes that folio and scheme; with "full book" ticked, so does every one this entity's
   earlier files at this registrar had that this file does not. Written as a newer row marked removed,
   the way a holding removed by hand is (maState). */
function rtaClosings(kind, read, entityId, rta, fullBook){
  const out = [];
  const st = maState();
  const plat = maKey(rtaPlatformName(entityId));
  const rtaLabel = rtaSource(rta).label;
  const keyOf = r => rtaNorm(r.identifier) + '|' + (String(r.isin || '').toUpperCase() || (typeof maSchemeKey === 'function' ? maSchemeKey(r.security_name) : rtaNorm(r.security_name)));
  const cur = (kind === 'sip' ? st.sips : st.holdings).filter(r => r.platform_key === plat && r._u && r._u.rta === rtaLabel && r.product === 'MF');
  const ident = r => ({client_name: r._c && r._c.name !== MA_UNASSIGNED ? r._c.name : r.client_name, pan: (r._c && r._c.pan) || r.pan || null, cid: (r._c && r._c.clientId) || r.cid || '',
    security_name: r.security_name, isin: r.isin || null, identifier: r.identifier || null, removed: true,
    src: {rta: rtaLabel, entity: rtaEntity(entityId).label, closed: true}});
  if(kind === 'aum'){
    const zeroKeys = new Set(read.zero.map(keyOf));
    cur.filter(r => zeroKeys.has(keyOf(r))).forEach(r => out.push(Object.assign(ident(r), {why: 'zero'})));
  }
  if(fullBook){
    const inFile = new Set(read.rows.map(keyOf).concat(read.zero.map(keyOf)));
    const sipKey = r => keyOf(r) + '|' + (r.start_date || '') + '|' + (r.sip_amount || '');
    const inFileSip = new Set(read.rows.map(sipKey));
    cur.forEach(r => {
      if(kind === 'aum' ? inFile.has(keyOf(r)) : inFileSip.has(sipKey(r))) return;
      if(out.some(x => keyOf(x) === keyOf(r) && x.cid === ((r._c && r._c.clientId) || r.cid || ''))) return;
      const x = ident(r);
      if(kind === 'sip'){ x.start_date = r.start_date || null; x.sip_amount = r.sip_amount || null; }
      out.push(Object.assign(x, {why: 'missing'}));
    });
  }
  return out;
}

/* ---- one file ------------------------------------------------------------ */
async function rtaImportOne(job, ctx){
  const res = {job, notes: [], read: null};
  const ent = rtaEntity(job.entity), src = rtaSource(job.rta);
  if(typeof imGuard === 'function'){ imGuard('rta_files'); imGuard('rta_' + job.rta); }
  const file = await rtaTables(job.file, ctx.password);
  const found = rtaFind(file.tables);
  if(!found) throw new Error('No table of folios was found in this file: BOSS looks for columns such as folio, scheme, investor name and units, or SIP amount. '
    + 'Check it is a CAMS or KFintech AUM or SIP report.');
  const who = rtaWhichRta(found.heads, job.file.name);
  if(who.id && who.id !== job.rta)
    throw new Error('This looks like a ' + rtaSource(who.id).label + ' file (its columns are ' + rtaSource(who.id).label + '’s), not ' + src.label
      + '. Choose it under ' + ent.label + ' · ' + rtaSource(who.id).label + '.');
  if(!who.id) res.notes.push('the registrar could not be told from the columns; read as ' + src.label + ', as chosen');
  const kind = rtaWhichKind(found.map, found.heads);
  if(kind === 'txn')
    throw new Error('This is a transaction feed (purchases, redemptions, switches), not an AUM or SIP report. Holdings cannot be worked out from a part of '
      + 'the transactions; upload the registrar’s valuation / AUM report under AUM and its SIP registration report under SIP.');
  if(!kind) throw new Error('BOSS could not tell whether this is an AUM or a SIP report: it has neither a units / value column nor a SIP amount column.');
  if(kind === 'details') res.notes.push('an investor master file: it holds no balances or SIPs, so only the clients\u2019 details (PAN, date of birth, mobile, email) are read from it');
  else if(kind !== job.kind) res.notes.push('this is a ' + (kind === 'sip' ? 'SIP registration' : 'holdings (AUM)') + ' report, chosen under '
    + job.kind.toUpperCase() + ' — filed under ' + kind.toUpperCase());
  res.kind = kind;
  const read = rtaRead(found, kind, job.rta, job.entity);
  res.read = read;
  res.notes = res.notes.concat(read.notes);
  if(read.other.length && !read.rows.length && !read.zero.length){
    const other = RTA_ENTITIES.find(e => e.id !== job.entity);
    throw new Error('Every row in this file is ' + other.label + '’s (its broker codes are ' + other.label + '’s ARN). Choose it under '
      + other.label + ' · ' + src.label + '. Nothing was imported.');
  }
  const closings = kind === 'details' ? [] : rtaClosings(kind, read, job.entity, job.rta, ctx.fullBook);
  if(!read.rows.length && !closings.length){
    if(read.zero.length) throw new Error('Every folio in this file has a zero balance, and none of them is in BOSS. Nothing to import.');
    throw new Error('No row of this file could be imported' + (read.errors.length ? ': ' + read.errors.length + ' refused — see the error report' : '') + '.');
  }
  const platform = rtaPlatformName(job.entity);
  /* The client record first, so every row lands on a BOSS client. */
  const cl = await maApplyClients(read.rows, {clientId: '', clientName: '', create: ctx.createClients, overwrite: ctx.overwrite, rm: ctx.rm,
    platform, file: job.file.name});
  res.clients = cl;
  if(cl.created.length) res.notes.push(cl.created.length + ' new client' + (cl.created.length === 1 ? '' : 's') + ' added to BOSS');
  if(cl.updated) res.notes.push(cl.updated + ' client record' + (cl.updated === 1 ? '' : 's') + ' updated');
  const nAssigned = Object.values(cl.assigned || {}).reduce((n, l) => n + l.length, 0);
  if(nAssigned){ res.notes.push(nAssigned + ' client' + (nAssigned === 1 ? '' : 's') + ' given an RM'); await maTellRms(cl.assigned, platform + ' ' + src.label + ' upload'); }
  if(kind === 'details'){
    res.details = true; res.created = [];
    res.ok = !!(cl.updated || cl.created.length);
    if(!res.ok){ res.skipped = true; res.message = 'No change: every client\u2019s details were already in BOSS'; }
    return res;
  }
  const nZero = closings.filter(c => c.why === 'zero').length, nGone = closings.filter(c => c.why === 'missing').length;
  if(nZero) res.notes.push(nZero + ' folio' + (nZero === 1 ? '' : 's') + ' with a zero balance closed');
  if(nGone) res.notes.push(nGone + (kind === 'sip' ? ' SIP' : ' holding') + (nGone === 1 ? '' : 's') + ' not in this full book closed');
  closings.forEach(c => { delete c.why; });
  /* Large books are saved in parts, a client's rows never split between two. */
  const all = read.rows.concat(closings);
  const byClient = new Map();
  all.forEach(r => { const k = (r.pan || '') + '|' + maKey(r.client_name); if(!byClient.has(k)) byClient.set(k, []); byClient.get(k).push(r); });
  const parts = [];
  let cur = [];
  byClient.forEach(list => { if(cur.length && cur.length + list.length > RTA_CHUNK){ parts.push(cur); cur = []; } cur = cur.concat(list); });
  if(cur.length) parts.push(cur);
  const sha = await maSha256(file.buffer);
  res.created = [];
  for(let i = 0; i < parts.length; i++){
    /* full: false — an RTA file is never "the whole report" that replaces earlier files (multi-asset.js,
       28-12-2026): this import closes folios itself, by a zero balance or by "full book" (rtaClose…). */
    const created = await maCreateUpload({uploadType: 'platform', platform, product: 'MF', kind, rta: src.label, batchId: ctx.batchId, full: false,
      snapshotDate: ctx.snapDate || read.asOf || null, file: job.file.name, fileType: job.file.type || '', format: file.format, size: job.file.size,
      sha256: sha ? sha + (parts.length > 1 ? ':' + (i + 1) : '') : null, status: 'Processed',
      notes: ['Read as the ' + src.label + ' ' + (kind === 'sip' ? 'SIP' : 'AUM') + ' file of ' + ent.label].concat(parts.length > 1 ? ['part ' + (i + 1) + ' of ' + parts.length] : [])
        .concat(res.notes).join('; '),
      rows: parts[i], buffer: i === 0 ? file.buffer : null});
    res.created.push(created);
  }
  const saved = res.created.filter(c => !c.skipped);
  if(!saved.length){ res.skipped = true; res.message = (res.created[0] || {}).message || 'Nothing changed.'; }
  res.ok = !!saved.length;
  return res;
}

/* ---- the whole upload ---------------------------------------------------- */
async function rtaUploadAll(){
  if(RTA.busy) return;
  if(!maCanUpload()){ alert('You do not have permission to upload platform files.'); return; }
  const jobs = Object.keys(RTA.picked).filter(k => RTA.picked[k]).map(k => {
    const [kind, entity, rta] = k.split(':');
    return {key: k, kind, entity, rta, file: RTA.picked[k]};
  }).sort((a, b) => a.kind.localeCompare(b.kind));
  if(!jobs.length) return;
  const password = (document.getElementById('rtaPassword') || {}).value || '';
  const batchId = 'RTA-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const ctx = {password, batchId, fullBook: RTA.fullBook, createClients: RTA.createClients, overwrite: RTA.overwrite, rm: RTA.rm, snapDate: RTA.snapDate};
  RTA.busy = true; render();
  const results = [];
  try {
    for(let i = 0; i < jobs.length; i++){
      const job = jobs[i];
      RTA.msg = 'Reading ' + (i + 1) + ' of ' + jobs.length + ': ' + rtaEntity(job.entity).label + ' · ' + rtaSource(job.rta).label + ' · ' + job.kind.toUpperCase() + '…';
      const m = document.getElementById('rtaMsg'); if(m) m.textContent = RTA.msg;
      try { results.push(await rtaImportOne(job, ctx)); }
      catch(e){ results.push({job, error: (e && e.message) || String(e)}); }
    }
    /* One history line per file, with the rows it could not write. */
    for(const r of results){
      const read = r.read;
      const bad = read ? read.errors.concat(read.dups.map(d => ({n: d.n, verdict: 'Duplicate', why: d.why, cells: d.cells})),
        read.other.map(d => ({n: d.n, verdict: 'Other entity', why: d.why, cells: d.cells}))) : [];
      const ups = (r.created || []).filter(c => !c.skipped);
      const rowsIn = ups.reduce((n, c) => n + c.rowsCount, 0);
      const h = {id: uid('IMH'), module: 'Platform files · RTA · ' + rtaEntity(r.job.entity).label + ' · ' + rtaSource(r.job.rta).label + ' · ' + rtaKindLabel(r.kind || r.job.kind),
        file: r.job.file.name, total: read ? read.rows.length + read.zero.length + bad.length : 0, imported: r.details && r.clients ? r.clients.updated + r.clients.created.length : rowsIn, skipped: bad.length,
        date: new Date().toISOString(), by: currentUser, batchId, uploadId: ups[0] && ups[0].upload ? ups[0].upload.id : undefined,
        error: r.error || undefined};
      if(bad.length){
        const out = {headers: read.headers || [], file: r.job.file.name, at: h.date, rows: bad.sort((a, b) => a.n - b.n).slice(0, 5000)
          .map(x => ({n: x.n, verdict: x.verdict, why: x.why, cells: (x.cells || []).map(c => c == null ? '' : c)}))};
        DB[imFailedKey(h.id)] = out;
        if(await sset(imFailedKey(h.id), out) !== false) h.failedRows = out.rows.length;
      }
      r.histId = h.id;
      r.bad = bad;
      DB.importHistory = (DB.importHistory || []).concat([h]);
    }
    await save('importHistory');
    const ok = results.filter(r => r.ok);
    if(ok.length){
      await logAudit('Import', batchId, 'RTA files uploaded', ok.map(r => ({field: rtaEntity(r.job.entity).label + ' · ' + rtaSource(r.job.rta).label + ' · ' + rtaKindLabel(r.kind),
        oldValue: '', newValue: r.job.file.name + ' (' + r.created.filter(c => !c.skipped).map(c => 'v' + c.version + ', ' + c.rowsCount + ' rows').join('; ') + ')'})));
      const ids = [], snaps = [];
      ok.forEach(r => r.created.forEach(c => { if(!c.skipped && c.upload){ ids.push(c.upload.id); snaps.push(c.snapshotDate); } }));
      await maSyncCrm({asOn: snaps.sort().pop(), batchId, uploadIds: ids});
    }
  } finally {
    RTA.busy = false;
  }
  results.filter(r => r.ok || r.skipped).forEach(r => { delete RTA.picked[r.job.key]; });
  RTA.msg = '';
  RTA.result = {results, batchId};
  render();
  rtaShowResults();
}

function rtaShowResults(){
  const R = RTA.result; if(!R) return;
  const ok = R.results.filter(r => r.ok), bad = R.results.filter(r => r.error), skipped = R.results.filter(r => r.skipped);
  const title = ok.length ? (bad.length ? 'Imported with some problems' : 'RTA files imported') : 'Nothing was imported';
  const lines = R.results.map((r, i) => {
    const e = rtaEntity(r.job.entity), s = rtaSource(r.job.rta);
    const kind = rtaKindLabel(r.kind || r.job.kind);
    let res;
    if(r.error) res = `<span class="badge danger">Failed</span> <span class="small-note">${esc(r.error)}</span>`;
    else {
      const ups = (r.created || []).filter(c => !c.skipped);
      const n = ups.reduce((a, c) => a + c.rowsCount, 0);
      const matched = ups.reduce((a, c) => a + (c.matchedClients || 0), 0);
      const notIn = ups.reduce((a, c) => a + (c.unmatched || []).length, 0);
      const unchanged = ups.reduce((a, c) => a + (c.unchangedClients || 0), 0) + (r.created || []).filter(c => c.skipped).reduce((a, c) => a + (c.unchangedClients || 0), 0);
      const head = r.ok ? '<span class="badge ok">Imported</span>' : `<span class="badge muted">${esc(r.message || 'No change')}</span>`;
      const parts = [r.ok && !r.details ? n + (kind === 'SIP' ? ' SIP line' : ' holding line') + (n === 1 ? '' : 's') + ' saved' : '',
        matched ? matched + ' client' + (matched === 1 ? '' : 's') + ' matched' : '', notIn ? notIn + ' not in BOSS' : '',
        unchanged ? unchanged + ' unchanged' : ''].filter(Boolean).concat(r.notes || []);
      res = `${head} <span class="small-note">${esc(parts.join(' · '))}</span>`;
    }
    const read = r.read;
    const counts = read ? `<div class="small-note" style="margin:2px 0 0" data-rta-counts="${i}">${read.errors.length} refused · ${read.dups.length} duplicate${read.dups.length === 1 ? '' : 's'}
      · ${read.other.length} other entity${read.zero.length ? ' · ' + read.zero.length + ' zero balance' : ''}</div>` : '';
    const dl = r.bad && r.bad.length ? `<button class="btn sm" onclick="rtaDownloadErrors(${i})">⬇ Error report (${r.bad.length})</button>` : '';
    return `<tr><td>${esc(e.label)}</td><td>${esc(s.label)}</td><td>${esc(kind)}: ${esc(r.job.file.name)}</td><td>${res}${counts}</td><td>${dl}</td></tr>`;
  }).join('');
  openModal(title, `<div class="small-note" style="margin-top:0">${[ok.length ? ok.length + ' file' + (ok.length === 1 ? '' : 's') + ' imported' : '',
      skipped.length ? skipped.length + ' unchanged' : '', bad.length ? bad.length + ' failed' : ''].filter(Boolean).join(' · ')}</div>
    <div class="table-wrap" id="rtaResultTable"><table><thead><tr><th>Entity</th><th>RTA</th><th>File</th><th>Result</th><th></th></tr></thead>
    <tbody>${lines || '<tr><td colspan="5" class="empty">No file was read.</td></tr>'}</tbody></table></div>
    <div class="small-note">Refused, duplicate and other-entity rows are not written. Each file's error report is also kept in Setup › Import Management › Import history.</div>`,
    `<button class="btn" onclick="closeModal()">Close</button>
     ${ok.length ? `<button class="btn primary" onclick="closeModal(); navigate('dashboard')">Open the dashboard</button>` : ''}`, {wide: true});
}
function rtaDownloadErrors(i){
  const R = RTA.result; const r = R && R.results[i];
  if(!r || !r.bad || !r.bad.length) return;
  const heads = (r.read && r.read.headers) || [];
  const rows = [['Row in the file', 'What happened', 'Why'].concat(heads)].concat(r.bad.slice().sort((a, b) => a.n - b.n)
    .map(x => [x.n, x.verdict, x.why].concat((x.cells || []).map(c => c == null ? '' : c))));
  downloadXlsx([{name: 'Rows not imported', rows, boldRows: [0], autoWidth: true}],
    'BOSS_RTA_errors_' + String(r.job.file.name).replace(/\.[^.]+$/, '').replace(/[^\w\-]+/g, '_') + '.xlsx');
}

/* ---- the page ------------------------------------------------------------ */
function rtaPick(input){
  const k = input.getAttribute('data-rta');
  RTA.picked[k] = input.files && input.files[0] ? input.files[0] : null;
  if(!RTA.picked[k]) delete RTA.picked[k];
  render();
}
function rtaLastUpload(kind, entityId, rta){
  const plat = maKey(rtaPlatformName(entityId)), lab = rtaSource(rta).label;
  return maUploads().filter(u => u.rta === lab && maKey(u.platform) === plat && u.kind === kind && u.product === 'MF')
    .sort((a, b) => (b.seq || 0) - (a.seq || 0))[0] || null;
}
function rtaGridHtml(kind){
  const k = RTA_KINDS.find(x => x.id === kind);
  return `<div class="card" id="rtaGrid_${kind}">
    <div class="section-title" style="margin-top:0">${k.label} — RTA files</div>
    <div class="small-note" style="margin:0 0 8px">${esc(k.what.charAt(0).toUpperCase() + k.what.slice(1))} — one file per entity and registrar.</div>
    <div class="table-wrap"><table class="ma-matrix"><thead><tr><th>Entity</th>${RTA_SOURCES.map(s => `<th>${esc(s.label)}</th>`).join('')}</tr></thead>
    <tbody>${RTA_ENTITIES.map(e => `<tr><td><b>${esc(e.label)}</b><div class="small-note" style="margin:2px 0 0">Platform: ${esc(rtaPlatformName(e.id))}</div></td>
      ${RTA_SOURCES.map(s => {
        const key = kind + ':' + e.id + ':' + s.id, last = rtaLastUpload(kind, e.id, s.id);
        return `<td><input type="file" accept=".dbf,.xls,.xlsx,.csv,.txt" data-rta="${key}" onchange="rtaPick(this)" ${RTA.busy ? 'disabled' : ''}>
          ${RTA.picked[key] ? `<div class="small-note" style="margin:2px 0 0">${esc(RTA.picked[key].name)}</div>` : ''}
          <div class="small-note" style="margin:2px 0 0">${last ? 'Last: v' + last.version + ' · ' + esc(fmtDate(last.at)) + ' · data as of ' + maDate(last.snapshotDate) : 'Nothing uploaded yet'}</div></td>`;
      }).join('')}</tr>`).join('')}</tbody></table></div>
  </div>`;
}
function rtaSectionHtml(){
  maStyle();
  if(!maCanUpload()) return permissionWall('CMS');
  const cfg = rtaCfg();
  const may = rtaCanSetUp();
  const nPicked = Object.keys(RTA.picked).filter(k => RTA.picked[k]).length;
  const hist = maUploads().filter(u => u.rta).sort((a, b) => (b.seq || 0) - (a.seq || 0));
  const arnsSet = RTA_ENTITIES.some(e => rtaArns(e.id).length);
  return `<div id="rtaSection">
    ${moduleHeader({title: 'RTA files — CAMS and KFintech', subtitle: 'Mutual fund AUM and SIP files from the registrars, for Finowise and Freedom LifeX, kept apart'})}
    <div class="card">
      <div class="section-title" style="margin-top:0">Entities and ARN codes</div>
      <div class="small-note" style="margin:0 0 8px">Each entity's rows are uploaded under its own platform and never mixed with the other's.
        With the ARN codes entered, a row whose broker code is the other entity's is refused, and so is a row with an ARN that is neither's.${arnsSet ? '' : ' <b>No ARN codes are entered yet, so rows are not checked against them.</b>'}</div>
      <div class="form-grid">${RTA_ENTITIES.map(e => `<div class="field"><label>${esc(e.label)} ARN codes</label>
        <input type="text" id="rtaArn_${e.id}" value="${esc((cfg[e.id] || {}).arns || '')}" placeholder="e.g. ARN-12345, ARN-67890" ${may ? '' : 'disabled'}></div>`).join('')}</div>
      ${may ? `<button class="btn sm" style="margin-top:8px" onclick="rtaSaveArns()">Save ARN codes</button>` : `<div class="small-note">Only someone who may manage module settings can change these.</div>`}
    </div>
    <div class="card">
      <div class="section-title" style="margin-top:0">Options</div>
      <div class="form-grid">
        <div class="field"><label>Data as of <span class="small-note">(optional)</span></label>
          <input type="date" id="rtaSnapDate" value="${esc(RTA.snapDate)}" onchange="RTA.snapDate=this.value">
          <div class="small-note" style="margin:4px 0 0">Leave blank to use the NAV date in the file, or today.</div></div>
        <div class="field"><label>File password <span class="small-note">(only for locked Excel files)</span></label>
          <input type="password" id="rtaPassword" name="rta-file-password" autocomplete="new-password" placeholder="Optional">
          <div class="small-note" style="margin:4px 0 0">Used to open the file in this browser, never sent or stored.</div></div>
        <div class="field"><label>RM for clients without one</label>
          <select id="rtaRm" onchange="RTA.rm=this.value">${maRmOptionsHtml(RTA.rm, 'None')}</select></div>
      </div>
      <div style="margin-top:10px;display:flex;gap:18px;flex-wrap:wrap">
        <label class="row" style="gap:6px"><input type="checkbox" id="rtaCreateClients" ${RTA.createClients ? 'checked' : ''} onchange="RTA.createClients=this.checked">
          Add clients that aren't in BOSS yet</label>
        <label class="row" style="gap:6px"><input type="checkbox" id="rtaOverwrite" ${RTA.overwrite ? 'checked' : ''} onchange="RTA.overwrite=this.checked">
          Overwrite client details already filled in (PAN, mobile, email)</label>
        <label class="row" style="gap:6px"><input type="checkbox" id="rtaFullBook" ${RTA.fullBook ? 'checked' : ''} onchange="RTA.fullBook=this.checked">
          Each file is the entity's full book at that RTA: close folios and SIPs that are not in it</label>
      </div>
    </div>
    ${rtaGridHtml('aum')}
    ${rtaGridHtml('sip')}
    <div class="card">
      <div class="between">
        <span class="small-note" id="rtaMsg" style="margin:0">${esc(RTA.msg || (nPicked ? nPicked + ' file' + (nPicked === 1 ? '' : 's') + ' chosen' : 'Choose the files above'))}</span>
        <div class="row" style="gap:8px"><button class="btn" onclick="RTA.picked={}; RTA.msg=''; render()" ${RTA.busy ? 'disabled' : ''}>Clear</button>
          <button class="btn primary" id="rtaUploadAll" onclick="rtaUploadAll()" ${RTA.busy || !nPicked ? 'disabled' : ''}>${RTA.busy ? 'Importing…' : 'Import RTA files'}</button></div>
      </div>
      <div class="small-note" style="margin:10px 0 0"><b>What is read.</b>
        <b>CAMS</b> — AUM: R4 folio balances or R9 investor details with balances; SIP: R49 SIP / STP / SWP registrations (as .xls, .dbf, .csv or .txt).
        <b>KFintech</b> — AUM: MFSD203 AUM report; SIP: MFSD243 SIP registrations; MFSD211 investor master (client details only: PAN, date of birth, mobile, email).
        A transaction feed (CAMS R2, KFintech MFSD201) is recognised and refused: holdings are not worked out from transactions.
        Columns are recognised by their names, so their order does not matter; a .zip mailback is unzipped first.
        A SIP file chosen under AUM is filed under SIP; STP and SWP lines go in the SWP / STP tab; a zero balance closes the folio.</div>
    </div>
    <div class="card">
      <div class="between"><div class="section-title" style="margin:0">RTA upload history</div>
        <span class="small-note" style="margin:0">Every upload is kept; remove one to bring back the one before it.</span></div>
      ${maHistoryTable(hist.slice(0, 200), {empty: 'No RTA file uploaded yet.'})}
    </div>
  </div>`;
}
