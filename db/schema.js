/* THE MYSQL SCHEMA (15-12-2026).

   Every collection the CRM keeps becomes its own table. A record is stored
   exactly as the CRM wrote it (`body`, the record's JSON text), and the
   fields the system relates and filters by — the client, the lead, who owns
   it, the RM, the branch, dates, status — are real columns that MySQL
   derives from that record (STORED generated columns) and indexes.

   Why derived columns rather than copying each field into its own column by
   hand:
     · nothing can be lost. Records carry fields this file does not list —
       custom fields a firm defines in Setup, form answers, fields a later
       release adds — and they travel in `body` untouched;
     · the columns can never disagree with the record, because MySQL computes
       them from it on every write. There is one copy of each fact.
     · a new relationship column is one line here and one migration, with no
       data rewritten by hand.

   Kinds of store, and where each goes:
     list     an array of records (leads, clients, tasks, …): one table each,
              in ENTITIES below; an array store not listed here goes to
              `list_rows`, keyed by its store name.
     object   a settings-like object (config, settings, hrConfig, …): one row
              per top-level entry in `object_entries`, so saving one section
              of the configuration does not rewrite the rest.
     family   keys made per record — `assetRows.<upload>`, `corpusRows.<id>`:
              their rows in `family_rows`.
     blob     uploaded files (`assetFile.<id>`, `queryFile.<id>`, …) and any
              store that is not JSON: the text as it is, in `blobs`.

   `store_keys` lists every store with its kind and a version number that
   moves on every change, which is what optimistic concurrency checks
   against. `seq` keeps each list in the order the CRM had it. */

/* Relationship columns every record table has. A record without the field
   has NULL there. [column, JSON field, indexed] */
const COMMON = [
  ['id', 'id', true],
  ['client_id', 'clientId', true],
  ['lead_id', 'leadId', true],
  ['user_id', 'userId', true],
  ['assign_to', 'assignTo', true],
  ['assigned_to', 'assignedTo', true],
  ['created_by', 'createdBy', true],
  ['rm_name', 'rmName', true],
  ['branch', 'branch', true],
  ['record_id', 'recordId', true],
  ['deleted_at', 'deletedAt', false],
  ['created_at', 'createdAt', false],
  ['updated_at', 'updatedAt', false],
];

/* The collections, with the columns each one is searched, sorted or scoped
   by beyond the common ones. [column, JSON field, indexed] */
const ENTITIES = {
  leads: [['first_name', 'firstName', false], ['last_name', 'lastName', false], ['mobile', 'mobile', true], ['email', 'email', true],
    ['stage', 'stage', true], ['status', 'status', true], ['source', 'source', false]],
  clients: [['cms_name', 'cmsName', true], ['pan', 'pan', true], ['mobile', 'mobile', true], ['email', 'email', true],
    ['cms_stage', 'cmsStage', true], ['status', 'status', true], ['ops_member', 'opsMember', true], ['relationship_member', 'relationshipMember', true]],
  reviews: [['meeting_date', 'meetingDate', true], ['rms_status', 'rmsStatus', true], ['review_type', 'reviewType', false]],
  tasks: [['due_date', 'dueDate', true], ['overall_status', 'overallStatus', true], ['parent_task_id', 'parentTaskId', true], ['task_type', 'taskType', false]],
  team: [['email', 'email', true], ['name', 'name', false], ['role', 'role', true], ['scope', 'scope', false], ['parent_user_id', 'parentUserId', true],
    ['status', 'status', true]],
  meetings: [['scheduled_date', 'scheduledDate', true], ['status', 'status', true]],
  callEntries: [['logged_by', 'loggedBy', true], ['call_date', 'callDate', true], ['status', 'status', true]],
  workActivities: [['date', 'date', true], ['status', 'status', true]],
  businessEntries: [['status', 'status', true], ['product_category', 'productCategory', false]],
  transactions: [['status', 'status', true], ['allocation_id', 'allocationId', true]],
  recommendations: [['status', 'status', true]],
  platformHoldings: [['folio', 'folio', true], ['scheme_code', 'schemeCode', true], ['upload_id', 'uploadId', true]],
  platformSips: [['folio', 'folio', true], ['upload_id', 'uploadId', true]],
  aumMonthly: [['month', 'month', true]],
  communications: [['at', 'at', true], ['channel', 'channel', false], ['module', 'module', false]],
  auditLog: [['at', 'at', true], ['by_user', 'by', true], ['action', 'action', false]],
  notifications: [['at', 'at', true], ['kind', 'kind', false]],
  insPolicies: [['status', 'status', true], ['next_due_date', 'insNextDueDate', true], ['module', 'module', true], ['policy_no', 'insPolicyNo', true]],
  hrAttendance: [['date', 'date', true]],
  hrLeave: [['status', 'status', true], ['from_date', 'from', true], ['to_date', 'to', false]],
  hrRegularizations: [['date', 'date', true], ['status', 'status', true]],
  hrCompOff: [['date', 'date', true], ['status', 'status', true]],
  hrLearning: [], hrSourceMaps: [], hrIncentives: [], hrAppraisals: [],
  djtEntries: [['date', 'date', true]],
  docLinks: [['token', 'token', true], ['status', 'status', true]],
  docSubmissions: [['link_id', 'linkId', true], ['at', 'at', false]],
  queries: [['status', 'status', true]],
  queryReplies: [['query_id', 'queryId', true]],
  supportQueries: [['status', 'status', true]],
  recordNotes: [],
  clientGoals: [], clientDocuments: [], clientFeedback: [], clientMerges: [],
  moms: [['meeting_id', 'meetingId', true]],
  projects: [['status', 'status', true]], projectTasks: [['project_id', 'projectId', true]], projectClients: [['project_id', 'projectId', true]],
  campaigns: [], campaignRecipients: [['campaign_id', 'campaignId', true]],
  partners: [], approvals: [['status', 'status', true]], deleteRequests: [['status', 'status', true]], accessRequests: [['status', 'status', true]],
  assetUploads: [], importHistory: [], importUndo: [], importTemplates: [], importConfigs: [], importBatches: [], importReports: [],
  systematicUploads: [], exportHistory: [], backupHistory: [],
  reviewEdits: [['review_id', 'reviewId', true]], reviewReports: [['review_id', 'reviewId', true]],
  amcs: [], schemes: [['scheme_code', 'schemeCode', true]], commissionRates: [], multiProductSchemes: [],
  sops: [], creatives: [],
  sdcCourses: [], sdcProgress: [['course_id', 'courseId', true]], sdcResults: [['course_id', 'courseId', true]],
  apiConnectors: [], apiSyncRuns: [], apiReqLog: [['at', 'at', true]], apiInbox: [], webhooks: [], integrationConnectors: [],
  automationRules: [], automationExecutionLog: [], slaRules: [], errorLog: [['at', 'at', true]], settingsAudit: [['at', 'at', true]],
  campaignTemplates: [], complianceItems: [],
};

/* The fields access.js reads an owner or a person from, as columns on the tables its rules cover
   (migration 2). Columns a table already has are not added twice. */
const OWNER_COLS = [['logged_by', 'loggedBy'], ['owner', 'owner'], ['imported_by', 'importedBy'], ['by_user', 'by'], ['sent_by', 'sentBy'],
  ['assigned_by', 'assignedBy'], ['original_assignee', 'originalAssignee'], ['completed_by', 'completedBy'], ['record_module', 'recordModule'],
  ['relationship_member', 'relationshipMember'], ['operations_member', 'operationsMember']];
const OWNER_TABLES = ['leads', 'clients', 'reviews', 'tasks', 'queries', 'recommendations', 'meetings', 'callEntries', 'businessEntries',
  'transactions', 'platformHoldings', 'platformSips', 'projects', 'communications', 'sdcResults', 'hrLearning', 'recordNotes', 'docSubmissions', 'docLinks'];
/* The people a record names inside lists — kept in record_people. */
function peopleOf(collection, r) {
  if (!r || typeof r !== 'object') return [];
  const out = new Set();
  if (collection === 'tasks') (Array.isArray(r.assignHistory) ? r.assignHistory : []).forEach((h) => { if (h) [h.by, h.from, h.to].forEach((p) => p && typeof p === 'string' && out.add(p.slice(0, 191))); });
  return Array.from(out);
}

/* Stores held as objects; each top-level entry is a row of object_entries. */
const OBJECT_STORES = new Set(['config', 'settings', 'hrConfig', 'systemState']);

/* Keys made per record: <family>.<suffix>. Arrays go to family_rows, anything else to blobs. */
const FAMILY_RE = /^([A-Za-z][A-Za-z0-9]*)\.(.+)$/;

const snake = (s) => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
const tableOf = (collection) => 'c_' + snake(collection);
const q = (name) => '`' + String(name).replace(/`/g, '``') + '`';

/* MySQL computes the column from the record. LEFT() keeps an over-long or
   odd value (a number, an object) from failing the write: the column is for
   finding records, the record itself is in body. */
/* A record can hold half of a character pair (a cut-off emoji). JavaScript keeps it, and writes it as
   \\udXXX; MySQL's JSON reader refuses it. Only for working out the column is it read as the
   replacement character — the record in body keeps it as it is. (JSON.stringify writes every whole
   character as itself, so any \\udXXX in a body is one of these halves.) */
const SAFE_BODY = "IF(JSON_VALID(`body`), `body`, REGEXP_REPLACE(`body`, '\\\\\\\\u[dD][89a-fA-F][0-9a-fA-F]{2}', '\\\\\\\\ufffd'))";
function genCol(col, field) {
  const path = '$.' + JSON.stringify(field);
  return q(col) + " VARCHAR(191) GENERATED ALWAYS AS (LEFT(JSON_UNQUOTE(JSON_EXTRACT(" + SAFE_BODY + ", '" + path.replace(/'/g, "''") + "')), 191)) STORED";
}
function columnsOf(collection) {
  const seen = new Set(), out = [];
  COMMON.concat(ENTITIES[collection] || []).forEach(([col, field, idx]) => {
    if (seen.has(col)) return; seen.add(col); out.push({ col, field, idx });
  });
  return out;
}
function entityTableSql(collection) {
  const cols = columnsOf(collection);
  const lines = [
    '`seq` BIGINT NOT NULL',
    '`body` LONGTEXT NOT NULL',
    '`row_version` INT NOT NULL DEFAULT 1',
    '`changed_at` TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)',
  ].concat(cols.map((c) => genCol(c.col, c.field)));
  lines.push('PRIMARY KEY (`seq`)');
  cols.filter((c) => c.idx).forEach((c) => lines.push('KEY ' + q('ix_' + c.col) + ' (' + q(c.col) + ')'));
  return 'CREATE TABLE IF NOT EXISTS ' + q(tableOf(collection)) + ' (\n  ' + lines.join(',\n  ') +
    '\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci';
}

module.exports = { OWNER_COLS, OWNER_TABLES, peopleOf, SAFE_BODY, genCol, COMMON, ENTITIES, OBJECT_STORES, FAMILY_RE, tableOf, columnsOf, entityTableSql, q, snake };
