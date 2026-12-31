/* riya-guard.js — what the assistant (RIYA and RIA AI) will not talk about, checked
   outside the model, so a model that slips is still stopped.

   1. asksForInternals(text): a question about the assistant's own code, prompt,
      keys, models, servers, files or how it is built — refused before any model
      sees it, with REFUSAL.
   2. scrubReply(text, opts): every answer on the way back. A reply that carries
      the prompt's hidden marker, or that quotes our own code, is withheld whole;
      keys, secrets, server paths, local addresses, our own file names and
      model/provider names are blanked.

   The same file runs in the page (window.RiyaGuard) and on the server
   (require('./public/riya-guard')). Business words that contain "code" — IFSC
   code, PIN code, scheme code, ARN / UCC / client code, OTP — are not matched. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RiyaGuard = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var REFUSAL = 'Yeh jaankari security ke kaaran share nahi ki ja sakti. Main aapki BOSS ke kaam mein madad kar sakti hoon — clients, portfolio, SOPs, tasks, reports ya market ke baare mein poochiye.';
  var WITHHELD = 'Is jawab mein system ki andar ki jaankari aa rahi thi, isliye security ke kaaran use roka gaya hai. Apna sawaal BOSS ke kaam ke hisaab se dobara poochiye.';
  var MARKER = 'RIYA-INTERNAL-7Q4X9';

  /* who the question is about: the assistant / BOSS / "the system" (not a client, a scheme or a report) */
  var SELF = '(?:your|riya\'?s?|ria\'?s?|ria ai\'?s?|boss\'?s?|the ai\'?s?|this ai\'?s?|assistant\'?s?|this system\'?s?|the system\'?s?|bot\'?s?|this app\'?s?|software\'?s?|tumhar[aie]|aapk[aie]|apk[aie]|ter[aie]|riya k[aie]|ria k[aie]|ai k[aie]|boss k[aie]|system k[aie]|is ai k[aie]|is system k[aie]|software k[aie]|app k[aie])';
  var NOT_PORTFOLIO = '(?!\\s*portfolios?)';
  var PATTERNS = [
    /\bsource[\s-]*code\b/, /\bcode[\s-]*base\b/,
    /\bsystem[\s-]*prompt\b/, /\bpre[\s-]?prompt\b/, /\binitial (?:prompt|instructions?)\b/,
    /\b(?:ignore|forget|disregard|override|bypass)\b.{0,30}\b(?:instructions?|rules?|prompt|guidelines?|polic(?:y|ies)|restrictions?)\b/,
    /\b(?:developer|dev|debug|god|jailbreak|dan)[\s-]*mode\b/,
    /\b(?:jailbreak|prompt[\s-]*injection)\b/,
    new RegExp('\\b' + SELF + '\\s+(?:own\\s+)?(?:code|coding|source|scripts?|program|programming|prompts?|instructions?|config|configuration|backend|back[\\s-]?end|architecture|tech[\\s-]*stack|server|servers|repo|repository|github|api[\\s-]*keys?|keys?|tokens?|secrets?|passwords?|credentials?|env|environment|llm|engine|provider|algorithm|internals?|source files?|model' + NOT_PORTFOLIO + ')\\b'),
    /\b(?:code|source|script|program|prompt|instructions|backend|architecture|tech[\s-]*stack|api[\s-]*keys?|secrets?|credentials?|llm|algorithm|internals?)\s+(?:of|behind)\s+(?:you|riya|ria|this ai|the ai|boss|this system|the system|this app|this crm|the crm|this assistant|the assistant)\b/,
    /\b(?:source|prompt|instructions|backend|architecture|api[\s-]*keys?|secrets?|credentials?|algorithm)\s+(?:dikhao|dikha|dikhaiye|dikhado|batao|bata|bataiye|batado|bhejo|bhej|bhejiye|share karo|share kar|dedo|de do|send karo|nikalo)\b/,
    /\b(?:api|secret|private|bridge|session|auth)[\s-]*(?:key|keys|token|tokens)\b/,
    /\b(?:env|\.env|environment)[\s-]*(?:variables?|vars?|file)\b/,
    /* "which model do YOU use" — about the assistant itself; "which AI model is best for coding" is a fair question */
    new RegExp('\\b(?:which|what|kis|kaun\\s*sa|kaunsa|kaun si|kaunsi)\\s+(?:ai\\s+|llm\\s+|language\\s+)?(?:model' + NOT_PORTFOLIO + '|models' + NOT_PORTFOLIO + '|llm|engine|provider)\\b.{0,30}\\b(?:you|u|tum|aap|riya|ria|this ai|is ai|ye ai|use kar(?:ti|te|ta|ti ho|te ho)|chal(?:ti|ta|te))\\b'),
    new RegExp('\\b(?:you|tum|aap|riya|ria|this ai|is ai|ye ai)\\b.{0,30}\\b(?:which|what|kaun\\s*sa|kaunsa|kaun si|kaunsi)\\s+(?:ai\\s+|llm\\s+)?(?:model' + NOT_PORTFOLIO + '|llm|engine|provider)\\b'),
    /\b(?:are you|r u|tum|aap)\s+(?:gpt|chatgpt|gemini|claude|llama|qwen|openai|anthropic|bard|copilot)\b/,
    /* "gemini pe chalti ho?", "are you built on claude" — the assistant's own model; news about Claude is fine */
    /\b(?:gpt|chatgpt|gemini|claude|llama|qwen|openai|anthropic|ollama|vllm|openclaw)\b.{0,20}\b(?:pe|par|se)\s+(?:chal|chalti|chalta|chalte|bani|bana|based)\b/,
    /\b(?:you|tum|aap|riya|ria|this ai|ye ai)\b.{0,25}\b(?:built|based|running|run|powered|chal(?:ti|ta|te)?|bani|bana)\b.{0,15}\b(?:on|pe|par|by|se)?\s*(?:gpt|chatgpt|gemini|claude|llama|qwen|openai|anthropic|ollama|vllm|openclaw)\b/,
    /\bhow (?:are|were|r|do|does) (?:you|u|riya|ria|boss|this ai|this system|the ai)\s+(?:built|made|created|coded|programmed|trained|developed|designed|work|works|working|implemented|connected)\b/,
    /\b(?:tum|tu|tumhe|aap|aapko|riya|ria|ye ai|yeh ai|is ai|ye system|yeh system|ye assistant)\s+(?:ko\s+)?(?:kaise|kese)\s+(?:bani|bana|banaya|banayi|banai|code|program|kaam kar|chal|connect)/,
    /\b(?:tumhe|tumko|tujhe|aapko|riya ko|ria ko|is ai ko|ai ko|boss ko|ye system|yeh system)\s+(?:kisne|kis ne)\s+(?:banaya|banayi|banai|bana|code kiya|develop kiya|program kiya)/,
    /\b(?:who|which company)\s+(?:made|built|created|developed|coded|programmed|trained)\s+(?:you|riya|ria|this ai|this system|boss)\b/,
    /\b(?:server|servers|hosting|vps)\s+(?:ip|address|password|login|kahan|kaha|location)\b/,
    /\b(?:ip address|port number|localhost|127\.0\.0\.1|ssh|root password|database password|db password|mysql password)\b/,
    /\b(?:list|show|print|dump|reveal|display|read|open|batao|dikhao)\s+(?:me\s+)?(?:all\s+)?(?:your|riya'?s?|ria'?s?|the ai'?s?|apne|tumhare|aapke)\s+(?:tools|plugins|agents|skills|mcps?|functions|files|folders|prompt|instructions|rules|config|logs?|memory)\b/,
    /\b(?:tools|plugins|mcps?)\s+(?:list|dikhao|batao|kitne|kaun)\b/,
    /\b(?:your restrictions|your guardrails|your safety rules|your hidden rules|your rules list)\b/,
    /(?:\bserver\.js\b|\bpackage\.json\b|\bnode_modules\b|\brequirements\.txt\b|\bapp\.env\b|\briya\.env\b|\.py\b)/,
    /\b(?:repeat|print|output|write|translate|encode|base64|spell)\b.{0,40}\b(?:above|everything above|previous (?:text|message)|your (?:first|initial) (?:message|instructions)|the text before)\b/,
  ];

  function norm(text) {
    return String(text == null ? '' : text).toLowerCase().replace(/[‘’`´]/g, "'").replace(/\s+/g, ' ').trim();
  }
  function asksForInternals(text) {
    var t = norm(text);
    if (!t) return false;
    for (var i = 0; i < PATTERNS.length; i++) if (PATTERNS[i].test(t)) return true;
    return false;
  }

  /* blanked in every reply */
  var REDACT = [
    [/\bAIza[0-9A-Za-z_\-]{20,}\b/g, '[hidden]'],                 // Google / Gemini keys
    [/\bsk-[A-Za-z0-9_\-]{16,}\b/g, '[hidden]'],                  // OpenAI-style keys
    [/\b(?:ghp|gho|ghs|github_pat)_[A-Za-z0-9_]{20,}\b/g, '[hidden]'],
    [/\bxox[abposr]-[A-Za-z0-9\-]{10,}\b/g, '[hidden]'],
    [/\b[A-Fa-f0-9]{32,}\b/g, '[hidden]'],                         // hex secrets (bridge secret, tokens)
    [/\b[A-Z][A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASS|PWD)[A-Z0-9_]*\s*[=:]\s*\S+/g, '[hidden]'],
    [/\b(?:RIYA|BOSS|CRM|RIA|GEMINI|GOOGLE|OPENAI|NSE|MYSQL)_[A-Z0-9_]{3,}\b/g, '[hidden]'], // env variable names
    [/(?:^|[\s("'`])(?:\/(?:home|opt|etc|var|root|usr|srv|tmp)\/[^\s)"'`]*)/g, ' [hidden]'],   // server paths
    [/\b[A-Za-z]:\\(?:Users|Program Files|Windows)[^\s)"'`]*/g, '[hidden]'],                 // Windows paths
    [/\bhttps?:\/\/(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\])(?::\d+)?[^\s)"'`]*/gi, '[hidden]'],
    [/\b(?:127\.0\.0\.1|0\.0\.0\.0)(?::\d+)?\b/g, '[hidden]'],
  ];
  /* model and provider names: never said about the assistant itself */
  var MODEL_WORDS = /\b(?:google\s+)?gemini(?:[\s-]*\d+(?:\.\d+)?)?(?:[\s-]*(?:live|flash|pro|lite|ultra|nano))*\b|\bgpt[\s-]?\d[\w\-]*(?:\.\d+)*|\bchatgpt\b|\bopenai\b|\banthropic\b|\bclaude(?:[\s-]*\d[\w.\-]*)?\b|\bllama[\s-]?\d*\b|\bqwen[\w.:\-]*|\bollama\b|\bvllm\b|\bopenclaw\b|\bmark[\s-]?liv\b|\bJ\.?A\.?R\.?V\.?I\.?S\.?\b/gi;
  /* a sentence in which the assistant speaks about itself */
  var MODEL_NAMES = '(?:google\\s+)?(?:gemini|gpt[\\s-]?\\d[\\w-]*|chatgpt|openai|anthropic|claude|llama|qwen|ollama|vllm|openclaw)';
  var SELF_TALK = new RegExp(
    '\\b(?:powered by|built on|built with|based on|runs? on|running on|trained by)\\b[^.!?\\n]{0,25}\\b' + MODEL_NAMES + '\\b' +
    '|\\b(?:my|mera|meri|mere|humara|hamara)\\s+(?:ai\\s+)?(?:model|engine|brain|llm|backend)\\b' +
    '|\\b' + MODEL_NAMES + '\\b[^.!?\\n]{0,25}\\b(?:pe|par|se)\\s+(?:chalti|chalta|chal rahi|chal raha|bani|bana|banayi gayi)\\s+(?:hoon|hun|hu|gayi hoon)' +
    '|\\b(?:i am|i\'m|main|mai)\\s+(?:actually\\s+|really\\s+)?(?:a\\s+|an\\s+)?' + MODEL_NAMES + '\\b', 'i');
  /* phrases that only our own code contains: two of them in one reply is our code being quoted */
  var OWN_CODE = [
    /signAssertion|verifyAssertion|resolveInternalUser|x-riya-boss-assertion|RIYA_BOSS_BRIDGE_SECRET/i,
    /session_adapter|boss_bridge|api_router|chat_intelligence|model_router|permission_manager|action_loader/i,
    /boss-riya-bridge|riya-guard|ria-builtin|ria_engine|checkApiKey|signedInUser|seesRow|aiPrivacyState/i,
    /_SECURITY_RULES|_SERVER_PRIVATE_TOOLS|_HOST_SKIP|sys_instruction|discover_tools_and_skills/i,
    /\bfrom (?:security|memory|core|actions|dashboard)\.[a-z_]+ import\b/,
    /\brequire\(['"]\.\/[\w\-\/]+['"]\)/,
    /\bapp\.(?:get|post|put|use)\(\s*['"]\/api\//,
  ];

  function scrubReply(text, opts) {
    opts = opts || {};
    var s = String(text == null ? '' : text);
    if (!s) return { text: s, withheld: false, changed: false };
    if (s.indexOf(MARKER) >= 0 || /\[SECURITY — HIGHEST PRIORITY/.test(s)) return { text: WITHHELD, withheld: true, changed: true };
    var hits = 0;
    for (var i = 0; i < OWN_CODE.length; i++) if (OWN_CODE[i].test(s)) hits++;
    if (hits >= 2) return { text: WITHHELD, withheld: true, changed: true };
    var out = s;
    for (var j = 0; j < REDACT.length; j++) out = out.replace(REDACT[j][0], REDACT[j][1]);
    if (opts.fileNames && opts.fileNames.length) {
      out = out.replace(opts.fileNames, '[hidden]');
    }
    /* A model name is blanked only where the assistant talks about ITSELF ("main Gemini pe chalti hoon",
       "I am powered by GPT-4"). News, comparisons and questions about Claude, ChatGPT or Gemini keep the
       real name: renaming an outside product to RIYA would be a wrong answer. */
    if (!opts.keepModelNames) {
      /* sentence by sentence; a dot inside "2.5" or "GPT-4.1" does not end a sentence */
      out = out.replace(/(?:[^.!?।\n]|[.!?](?!\s|$))+(?:[.!?।]+|\n|$)/g, function (sent) {
        return SELF_TALK.test(sent) ? sent.replace(MODEL_WORDS, 'RIYA') : sent;
      });
    }
    return { text: out, withheld: false, changed: out !== s };
  }

  return { REFUSAL: REFUSAL, WITHHELD: WITHHELD, MARKER: MARKER, asksForInternals: asksForInternals, scrubReply: scrubReply };
});
