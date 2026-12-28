"""
core/intelligence/intent_understanding.py — Intent Understanding & Goal Classification Engine.
"""
from __future__ import annotations
import re
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional

@dataclass
class ParsedIntent:
    raw_prompt: str
    resolved_prompt: str
    primary_domain: str
    complexity: str
    risk_level: str
    action_type: str
    requires_approval: bool
    target_entities: Dict[str, Any] = field(default_factory=dict)
    confidence: float = 0.95
    is_greeting: bool = False

    def to_dict(self) -> Dict[str, Any]:
        return {
            "primary_domain": self.primary_domain,
            "complexity": self.complexity,
            "risk_level": self.risk_level,
            "action_type": self.action_type,
            "requires_approval": self.requires_approval,
            "target_entities": self.target_entities,
            "confidence": self.confidence,
            "is_greeting": self.is_greeting,
        }

class IntentUnderstanding:
    _CONSEQUENTIAL_PATTERNS = [
        re.compile(r"\b(delete|remove|erase|purge|drop table|destroy)\b", re.IGNORECASE),
        re.compile(r"\b(format|reset|wipe|rm -rf|del /f)\b", re.IGNORECASE),
        re.compile(r"\b(send email|send message|send sms|broadcast|post to)\b", re.IGNORECASE),
        re.compile(r"\b(transfer funds|make payment|pay invoice|submit payment)\b", re.IGNORECASE),
        re.compile(r"\b(change password|modify security|disable firewall|grant admin)\b", re.IGNORECASE),
    ]

    _CHROME_GPT_PATTERNS = [
        re.compile(r"\b(chrome-?gpt|chromegpt|auto-?gpt chrome|autogpt|autonomous chrome)\b", re.IGNORECASE),
    ]

    _CRM_PATTERNS = [
        re.compile(r"\b(crm|lead|leads|deal|deals|customer|pipeline|salesforce|hubspot|freedom lifex)\b", re.IGNORECASE),
        re.compile(r"\b(inspect crm|check crm|open crm|login to crm|view crm)\b", re.IGNORECASE),
    ]

    _BROWSER_PATTERNS = [
        re.compile(r"\b(chrome|browser|webpage|website|url|open page|navigate to|scrape)\b", re.IGNORECASE),
        re.compile(r"https?://[^\s]+", re.IGNORECASE),
    ]

    # Priority 1: Explicit local screenshot / artifact operations (English, Hinglish, Kannada-English).
    # Must NOT fall through to WebSearch, Gemini, or generic computer_settings.
    _SCREENSHOT_FOLDER_PATTERNS = [
        re.compile(
            r"\b(open|show|dikhao|dikha|torisi|kholo|khol)\b.{0,25}\b(screenshot|capture|image)\s+folder\b"
            r"|\bscreenshot\s+folder\b.{0,20}\b(open|show|dikhao|dikha|kholo|torisi|maadi)\b",
            re.IGNORECASE,
        ),
    ]
    _SCREENSHOT_OPEN_PATTERNS = [
        re.compile(
            r"\b(open|show|view|display|dikhao|dikha|kholo|khol|torisi|open\s+maadi)\b.{0,30}"
            r"\b(last\s+screenshot|latest\s+screenshot|captured\s+image|screenshot|saved\s+image)\b"
            r"|\b(screenshot|last\s+screenshot|latest\s+screenshot|captured\s+image)\b.{0,30}"
            r"\b(open|show|view|display|dikhao|dikha|kholo|khol|open\s+karke\s+dikhao|karke\s+dikhao|torisi|open\s+maadi)\b"
            r"|\bopen\s+karke\s+dikhao\b",
            re.IGNORECASE,
        ),
        re.compile(
            r"^\s*(last\s+screenshot|latest\s+screenshot|my\s+screenshot|the\s+screenshot|screenshot\s+image)\s*[?!.]*\s*$",
            re.IGNORECASE,
        ),
    ]
    _SCREENSHOT_CAPTURE_PATTERNS = [
        re.compile(
            r"\b(capture|take|grab|snap|save|lo|le\s+lo|lelo|capture\s+karo|tegiri|tegi)\b.{0,20}\bscreenshot\b"
            r"|\bscreenshot\b.{0,20}\b(capture|take|grab|snap|lo|le\s+lo|lelo|karo|lo\s+abhi|tegiri|tegi)\b"
            r"|\b(take\s+a\s+screenshot|capture\s+screen|save\s+screenshot)\b",
            re.IGNORECASE,
        ),
    ]
    _BROWSER_VISIBLE_PATTERNS = [
        re.compile(
            r"\b(browse\s+karke\s+dikhao|open\s+visible\s+browser|visible\s+browser|show\s+browser|"
            r"browser\s+open\s+karke\s+dikhao|browser\s+dikhao|browser\s+torisi|chrome\s+dikhao|"
            r"live\s+browser\s+dikhao|open\s+browser\s+visible)\b",
            re.IGNORECASE,
        ),
    ]

    _VISION_PATTERNS = [
        re.compile(r"\b(look at|see this|what is on (my|the) screen|read screen|ocr)\b", re.IGNORECASE),
        re.compile(r"\b(screen_process|inspect screen|camera)\b", re.IGNORECASE),
    ]

    _CODING_PATTERNS = [
        re.compile(r"\b(write code|python|debug|refactor|compile|run test|fix bug|create function)\b", re.IGNORECASE),
        re.compile(r"\b(?<!client\s)(?<!call\s)(?<!whatsapp\s)(?<!advisor\s)(?<!rm\s)(?<!sales\s)(?<!spoken\s)script\b", re.IGNORECASE),
    ]

    # A goal to build something is a coding order, not a research question.
    # Without this, "I have to create model" fell through to research and the
    # assistant answered with advice instead of a plan.
    _BUILD_PATTERNS = [
        re.compile(
            r"\b((i|we) (have|need|want) to (create|build|make|develop|train|code)"
            r"|(create|build|make|develop|train) ((me|us|a|an|the|my|new|new a) ){0,3}(model|app|application"
            r"|website|site|bot|api|classifier|dashboard|script|tool|game|database))\b",
            re.IGNORECASE),
        re.compile(
            r"\b(banani|banao|bana do|banana hai|banana h|develop karo|code karo"
            r"|model ban|app ban|website ban|project ban)\b",
            re.IGNORECASE),
    ]

    _MEMORY_PATTERNS = [
        re.compile(r"\b(remember|save rule|save detail|my address is|my phone is|yaad rakh|note kar)\b", re.IGNORECASE),
    ]

    _SELF_MODIFY_PATTERNS = [
        re.compile(r"\b(create tool|create plugin|create action|add feature|add plugin|self modify|new tool|new skill)\b", re.IGNORECASE),
    ]

    _RESEARCH_PATTERNS = [
        re.compile(r"\b(search for|google|research|find out|latest news|market data|weather in)\b", re.IGNORECASE),
    ]

    _SKILL_PATTERNS = [
        re.compile(r"\b(openclaw|skill|skills|plugin|plugins|github|gitcrawl|discord|slack|audit log|jira|docker|podman|summarize repo|clone repo|karpathy)\b", re.IGNORECASE),
        re.compile(r"\b(karpathy guidelines|use .{0,30}guidelines? (for|on|when) (the |my )?(code|coding|review|refactor)|guidelines for .{0,20}(code|coding|review|refactor))\b", re.IGNORECASE),
    ]

    _WEB_TO_API_PATTERNS = [
        re.compile(r"\b(extract (an?\s+)?api (from|of|for) )", re.IGNORECASE),
        re.compile(r"\b(convert|turn|transform) (a |the |this )?(web ?site|web ?page|site|page|url) (in)?to (json|an? api)\b", re.IGNORECASE),
        re.compile(r"\b(api-anything|web[- ]to[- ]api|web_to_api)\b", re.IGNORECASE),
        re.compile(r"\b(scrape|extract|pull) (the )?(page|site|website|article|headings|tables) (in)?to (json|markdown)\b", re.IGNORECASE),
    ]

    # Financial questions are gated on an explicit request. "Market" alone is
    # not enough ("market research", "open the market page"), and a greeting
    # must never reach the tool, so a greeting is stripped before matching.
    _GREETING_PREFIX = re.compile(
        r"^(?:(?:good\s+(?:morning|afternoon|evening)|namaste|namaskar|hey|hi|hello"
        r"|boss|riya|there)\b[\s,!.?]*)+",
        re.IGNORECASE)
    # Personal portfolio intent MUST be distinguished from general public market data
    # AND from hypothetical / third-party client advisory scenarios ("Client ka ₹20 lakh portfolio hai...")!
    _HYPOTHETICAL_ADVISORY_PORTFOLIO = re.compile(
        r"\b(client\s+ka|client'?s|kisi\s+client|agar\s+client|suppose|for\s+example|example|hypothetical|"
        r"trim\s+kyun|why\s+trim|kyun\s+kare|kaise\s+samjhayein|how\s+to\s+explain|concentration\s+risk|"
        r"value\s+after\s+var|holding\s+value|demat\s+holding\s+analyze|analyze\s+karo)\b"
        r"|₹\s*\d",
        re.IGNORECASE,
    )
    _PERSONAL_PORTFOLIO_PATTERNS = [
        re.compile(
            r"\b(my\s+portfolio|our\s+portfolio|mera\s+portfolio|mere\s+portfolio|meri\s+holdings?|"
            r"my\s+holdings?|all\s+(?:my\s+)?holdings?|saari\s+holdings?|sari\s+holdings?|"
            r"mere\s+stocks?|my\s+stocks?|mere\s+shares?|my\s+shares?|"
            r"mere\s+mutual\s+funds?|my\s+mutual\s+funds?|my\s+investments?|mere\s+investments?|"
            r"which\s+sips?|my\s+sips?|meri\s+sips?|am\s+i\s+running|"
            r"my\s+demat|mere\s+demat|mera\s+personal\s+(?:demat|portfolio)|what\s+should\s+i\s+do\s+with\s+my\s+portfolio|"
            r"abi\s+portfolio|abhi\s+portfolio)\b",
            re.IGNORECASE,
        ),
    ]
    _PORTFOLIO_CHECK_ALL_FOLLOWUP = re.compile(
        r"^\s*(?:saari|sari|sab|all|sb|puri|poori)\s+(?:holdings?\s+)?(?:check\s+karo|dikhao|batao|check|show|list)\s*[?!.]*\s*$",
        re.IGNORECASE,
    )

    _FINANCE_TOPIC = re.compile(
        r"\b(mutual\s*funds?|sip|swp|stp|elss|nav|navs|nifty(?:\s*(?:50|it|pharma|auto|fmcg|metal))?|sensex|bank\s*nifty|india\s*vix|vix|nse|bse|amfi|sebi|rbi|repo\s+rate|fii|dii|indices|index\s+levels?"
        r"|ltcg|stcg|tax[\s-]?free|tax[\s-]?harvest\w*|capital\s+gains?|cagr|xirr|expense\s+ratio|quartile|concentration|rebalanc\w*|allocation|trim|dividend|corpus|lumpsum|bonus|windfall"
        r"|mid[\s-]?cap|large[\s-]?cap|small[\s-]?cap|flexi[\s-]?cap|hybrid\s+fund|debt\s+fund|equity\s+(?:fund|mutual\s+fund)|guaranteed\s+return|bond\s+yield|inflation"
        r"|holding\s+value|value\s+after\s+var|after\s+haircut|demat|cams|kfintech|nsdl|cdsl|cas\s+statement"
        r"|stock\s+market|share\s+market|today'?s?\s+market|aaj\s+(?:ka\s+)?market|market\s+(?:report|update|status|summary|news|today)"
        r"|market\s+(?:kaisa|kaise|kya|kahan|haalat|trend)"
        r"|(?:hdfc|icici|sbi|axis|kotak|tcs|infosys|infy|reliance|ril|wipro|itc|tata\s+motors|airtel|bajaj\s+finance|hcl\s+tech|maruti|adani)(?:\s+bank)?\s+(?:vs\.?|versus|and|aur)\s+(?:hdfc|icici|sbi|axis|kotak|tcs|infosys|infy|reliance|ril|wipro|itc|tata\s+motors|airtel|bajaj\s+finance|hcl\s+tech|maruti|adani))\b", re.IGNORECASE)
    _FINANCE_ASK = re.compile(
        r"\b(give|get|show|tell|send|fetch|check|what|how|why|should|explain|analyze|analysis|review|audit|risk|profit|loss|faida|fayda|benefit"
        r"|latest|live|today'?s?|aaj|current|update|compare|comparison|vs\.?|versus"
        r"|report|summary|status|details|batao|bata|dikhao|samjhao|samjhayein|de\s+do|do|dedo|kya\s+hai|kaisa\s+hai|kaise\s+hai"
        r"|kaisa|kaise|kyun|kare|karein|kaam\s+karta|chal\s+raha|haalat|hegi|hegide|hegidhe)\b", re.IGNORECASE)

    _DATA_ANALYSIS_PATTERNS = [
        re.compile(r"\b(analyze\s+(?:this\s+|the\s+)?(?:csv|excel|xlsx|data|dataset|spreadsheet|table)|csv\s+analysis|excel\s+analysis|sql\s+query|run\s+sql|plot\s+(?:a\s+)?chart|create\s+(?:a\s+)?chart|make\s+(?:a\s+)?graph|data\s+comparison|compare\s+data)\b", re.IGNORECASE),
    ]
    _DOCUMENT_PATTERNS = [
        re.compile(r"\b(read\s+(?:this\s+|the\s+)?(?:pdf|docx|word|pptx|doc|document)|summarize\s+(?:this\s+|the\s+)?(?:pdf|docx|document|report)|create\s+(?:a\s+|an\s+)?(?:pdf|word|docx|pptx|presentation|ppt)|generate\s+(?:a\s+|an\s+)?report)\b", re.IGNORECASE),
    ]
    _CREATIVE_PATTERNS = [
        re.compile(r"\b(generate\s+(?:an?\s+)?(?:image|photo|picture|art|logo|poster|thumbnail|banner|video)|create\s+(?:an?\s+)?(?:image|poster|thumbnail|banner|logo|video)|draw\s+(?:me\s+)?(?:a|an)|image\s+banao|poster\s+banao|video\s+banao)\b", re.IGNORECASE),
    ]
    _AUTOMATION_PATTERNS = [
        re.compile(r"\b(schedule\s+(?:a\s+|this\s+)?task|automate\s+(?:this|my|a)|create\s+(?:a\s+)?workflow|set\s+(?:a\s+)?(?:reminder|monitor|alert)|monitor\s+(?:this|the|nifty|stock|site)|daily\s+(?:report|brief|alert))\b", re.IGNORECASE),
    ]

    # Queue controls are their own intent. Without this a bare "next" or
    # "change song" has no tool, and the model re-issues play with a made-up
    # query, which lands on the same top search result every time.
    _NEXT_TRACK = re.compile(
        r"^(?:riya\s*,?\s*)?(?:please\s+)?(?:next|skip)(?:\s+(?:the\s+|this\s+)?(?:song|track|one))?"
        r"(?:\s+please)?$|^change(?:\s+(?:the\s+)?(?:song|track))?(?:\s+please)?$"
        r"|^(?:next|agla)\s+(?:song|track|gaana)(?:\s+(?:chalao|bajao|lagao))?$",
        re.IGNORECASE)
    _MUSIC_PLAY = re.compile(
        r"\b(play|chalao|bajao|lagao|suno|sunao)\b.{0,40}\b(music|song|songs|gaana|gaane)\b"
        r"|\b(music|song|songs|gaana|gaane)\b.{0,40}\b(play|chalao|bajao|lagao|suno|sunao)\b",
        re.IGNORECASE)

    # Gesture control turns the camera on, so it is matched explicitly rather
    # than by a loose "gesture" keyword: "what is a gesture in design" must
    # never start a camera.
    _GESTURE_START = re.compile(
        r"\b(start|enable|activate|turn\s+on|open|begin|shuru)\b.{0,30}"
        r"\b(gesture(\s+control)?|hand\s+(tracking|control|gestures?)|webcam\s+control)\b"
        r"|\b(gesture(\s+control)?|hand\s+tracking)\b.{0,20}\b(on|start|enable|chalu\s+kar)\b"
        r"|\bgesture\s+control\s+(chalu|shuru|start)\s*kar",
        re.IGNORECASE)
    _GESTURE_STOP = re.compile(
        r"\b(stop|disable|deactivate|turn\s+off|close|end|band)\b.{0,30}"
        r"\b(gesture(\s+control)?|hand\s+(tracking|control|gestures?)|webcam\s+control)\b"
        r"|\b(gesture(\s+control)?|hand\s+tracking)\b.{0,20}\b(off|stop|disable|band)\b"
        r"|\bgesture\s+control\s+(band|off)\s*kar",
        re.IGNORECASE)

    _APPROVAL_PATTERNS = [
        re.compile(
            r"^\s*(?:yes|yep|yeah|ok(?:ay)?|sure|haan|han|ha|confirm(?:ed)?|approve(?:d)?|proceed|go\s+ahead|do\s+it|run\s+it|kar\s+do|chala\s+do)"
            r"(?:\s+(?:please|boss|riya|execute|excute|run|proceed|confirm|now|it|this|these|that|them|directly|dairectlly|dairectly|immediately|ahead|kar|karo|do|de))*\s*[!.?]*\s*$",
            re.IGNORECASE,
        ),
    ]

    _STOPWORDS = frozenset({"the", "a", "an", "in", "on", "at", "to", "for", "of",
                            "and", "or", "with", "using", "use", "apply", "please"})

    def _strip_greeting(self, text: str) -> str:
        return self._GREETING_PREFIX.sub("", text).strip()

    def _finance_request(self, text: str) -> bool:
        """Explicit market ask only: a finance topic plus a request intent."""
        body = self._strip_greeting(text)
        if not body or not self._FINANCE_TOPIC.search(body):
            return False
        return bool(self._FINANCE_ASK.search(body))

    def _next_track_request(self, text: str) -> bool:
        normalized = " ".join(text.strip(" \t,!.?;").split())
        return bool(self._NEXT_TRACK.match(normalized))

    def _web_to_api_request(self, text: str) -> bool:
        """A page-to-JSON extraction ask that carries (or names) a target URL."""
        if not any(pat.search(text) for pat in self._WEB_TO_API_PATTERNS):
            return False
        return bool(re.search(r"https?://\S+", text)) or bool(
            re.search(r"\b(api-anything|web[- ]to[- ]api|web_to_api)\b", text, re.IGNORECASE))

    def _skill_reference(self, text: str) -> bool:
        """True when the prompt names a catalogue skill (karpathy / skill-guidelines ask),
        even if coding or browser words are also present."""
        if any(pat.search(text) for pat in self._SKILL_PATTERNS[1:]):
            return True
        words = {w.strip(".,!?;:'\"()").lower() for w in text.split()}
        return "karpathy" in words - self._STOPWORDS

    def parse(self, resolved_prompt: str, raw_prompt: str = "") -> ParsedIntent:
        text = resolved_prompt.strip()
        raw = raw_prompt or text
        text_low = text.lower()

        risk_level = "safe"
        requires_approval = False
        for pat in self._CONSEQUENTIAL_PATTERNS:
            if pat.search(text):
                risk_level = "consequential"
                requires_approval = True
                break

        if risk_level != "consequential":
            if any(w in text_low for w in ("create", "write", "edit", "update", "save", "modify")):
                risk_level = "reversible"

        domain = "system"
        action_type = "general_query"
        entities: Dict[str, Any] = {}

        # A bare greeting is its own outcome: no domain, no tool, nothing to run.
        greeting = self._GREETING_PREFIX.match(text)
        is_greeting = bool(greeting) and not text[greeting.end():].strip(" \t,!.?;")
        if is_greeting:
            action_type = "greeting"

        if is_greeting:
            pass
        elif any(pat.match(text) for pat in self._APPROVAL_PATTERNS):
            domain = "approval"
            action_type = "approval_response"
            risk_level = "safe"
            requires_approval = False
        elif any(pat.search(text) for pat in self._PERSONAL_PORTFOLIO_PATTERNS) and not self._HYPOTHETICAL_ADVISORY_PORTFOLIO.search(text):
            domain = "personal_portfolio"
            action_type = "portfolio_check"
            entities["tool"] = "portfolio_check"
            entities["is_check_all"] = bool(re.search(r"\b(saari|sari|sab|all|puri|poori)\b", text_low))
            risk_level = "safe"
            requires_approval = False
        elif self._finance_request(text):
            domain = "finance"
            action_type = "market_report"
            entities["tool"] = "mutual_fund_market"
        elif self._GESTURE_STOP.search(text):
            # Stop is checked first: if both patterns could match, releasing the
            # camera is the safer reading.
            domain = "perception"
            action_type = "stop_gesture_control"
            entities["tool"] = "stop_gesture_control"
        elif self._GESTURE_START.search(text):
            domain = "perception"
            action_type = "start_gesture_control"
            entities["tool"] = "start_gesture_control"
        elif self._next_track_request(text):
            domain = "music"
            action_type = "skip_track"
            entities["tool"] = "play_background_music"
            entities["action"] = "next"
        elif self._MUSIC_PLAY.search(self._strip_greeting(text)):
            domain = "music"
            action_type = "play_music"
            entities["tool"] = "play_background_music"
            entities["action"] = "play"
            entities["query"] = text
        elif any(pat.search(text) for pat in self._CHROME_GPT_PATTERNS):
            # Route autonomous browsing requests to the real Playwright browser_control tool
            # (actions/chrome_gpt.py does not exist in this repository).
            domain = "browser"
            action_type = "autonomous_browse"
            entities["tool"] = "browser_control"
        elif any(pat.search(text) for pat in self._MEMORY_PATTERNS):
            domain = "memory"
            action_type = "save_memory"
            entities["tool"] = "save_boss_details"
            risk_level = "safe"
            requires_approval = False
        elif any(pat.search(text) for pat in self._SELF_MODIFY_PATTERNS):
            domain = "self_modify"
            action_type = "self_modify"
            entities["tool"] = "self_modify"
        elif any(pat.search(text) for pat in self._CRM_PATTERNS):
            domain = "crm"
            action_type = "crm_inspection"
            entities["tool"] = "crm_browser_agent"
        elif any(pat.search(text) for pat in self._SCREENSHOT_FOLDER_PATTERNS):
            domain = "screenshot"
            action_type = "open_screenshot_folder"
            entities["tool"] = "playwright_mcp"
            entities["action"] = "open_screenshot_folder"
            risk_level = "safe"
            requires_approval = False
        elif any(pat.search(text) for pat in self._SCREENSHOT_CAPTURE_PATTERNS) and not re.search(
            r"\b(last|latest|previous|saved|existing|pichla|pichli|kone|folder)\b", text_low
        ):
            domain = "screenshot"
            action_type = "capture_screenshot"
            entities["tool"] = "playwright_mcp"
            entities["action"] = "capture_screenshot"
            risk_level = "safe"
            requires_approval = False
        elif any(pat.search(text) for pat in self._SCREENSHOT_OPEN_PATTERNS):
            domain = "screenshot"
            is_last = bool(re.search(r"\b(last|latest|recent|previous|pichla|pichli|kone)\b", text_low))
            has_explicit_file = bool(re.search(r"\b[\w\-]+\.(png|jpe?g|webp|bmp|gif)\b", text_low))
            if has_explicit_file and not is_last:
                action_type = "open_screenshot"
                m = re.search(r"([\w\-./\\]+\.(?:png|jpe?g|webp|bmp|gif))", text, re.IGNORECASE)
                if m:
                    entities["filename"] = m.group(1)
            else:
                action_type = "open_last_screenshot"
            entities["tool"] = "playwright_mcp"
            entities["action"] = action_type
            entities["select_in_explorer"] = bool(re.search(r"\b(folder|explorer|select|locate)\b", text_low))
            risk_level = "safe"
            requires_approval = False
        elif any(pat.search(text) for pat in self._SCREENSHOT_CAPTURE_PATTERNS):
            domain = "screenshot"
            action_type = "capture_screenshot"
            entities["tool"] = "playwright_mcp"
            entities["action"] = "capture_screenshot"
            risk_level = "safe"
            requires_approval = False
        elif any(pat.search(text) for pat in self._BROWSER_VISIBLE_PATTERNS):
            domain = "browser"
            action_type = "open_browser_visible"
            entities["tool"] = "playwright_mcp"
            entities["action"] = "open_browser_visible"
            url_match = re.search(r"https?://\S+", text)
            if url_match:
                entities["url"] = url_match.group(0).rstrip(".,;)")
            risk_level = "safe"
            requires_approval = False
        elif any(pat.search(text) for pat in self._VISION_PATTERNS):
            domain = "vision"
            action_type = "screen_inspect"
            entities["tool"] = "screen_processor"
        elif self._web_to_api_request(text):
            domain = "web_extract"
            action_type = "web_to_api"
            entities["tool"] = "web_to_api"
            url_match = re.search(r"https?://\S+", text)
            if url_match:
                entities["url"] = url_match.group(0).rstrip(".,;)")
        elif self._skill_reference(text):
            domain = "skill"
            action_type = "openclaw_skill_execution"
            entities["tool"] = "openclaw_skills"
        elif any(pat.search(text) for pat in self._CODING_PATTERNS) or \
                any(pat.search(text) for pat in self._BUILD_PATTERNS):
            domain = "coding"
            action_type = "code_assist"
            entities["tool"] = "code_helper"
        elif any(pat.search(text) for pat in self._BROWSER_PATTERNS):
            domain = "browser"
            action_type = "web_interaction"
            entities["tool"] = "browser_control"
        elif any(pat.search(text) for pat in self._SKILL_PATTERNS):
            domain = "skill"
            action_type = "openclaw_skill_execution"
            entities["tool"] = "openclaw_run"
        elif re.search(r"\b(follow[\s\-]?ups?|pending tasks?|due tasks?)\b", text_low):
            domain, action_type, entities["tool"] = "boss_tasks", "boss_followups", "boss_followups"
        elif re.search(r"\b(sop|sops|standard operating procedure|company policy|internal procedure)\b", text_low):
            domain, action_type, entities["tool"] = "boss_sop", "boss_sop_search", "boss_sop_search"
        elif re.search(r"\b(financial plan|goal plan|retirement plan)\b", text_low):
            domain, action_type, entities["tool"] = "boss_planning", "boss_financial_plan", "boss_financial_plan"
        elif re.search(r"\b(book report|business report|client report|review report|aum summary)\b", text_low):
            domain, action_type, entities["tool"] = "boss_reports", "boss_reports", "boss_reports"
        elif re.search(r"\b(sdc|lms|training course|courses|learning center)\b", text_low):
            domain, action_type, entities["tool"] = "boss_sdc", "boss_sdc_lookup", "boss_sdc_lookup"
        elif re.search(r"\b(create.*task|add.*follow[\s\-]?up|schedule.*follow[\s\-]?up)\b", text_low):
            domain, action_type, entities["tool"] = "boss_tasks", "boss_create_task", "boss_create_task"
            risk_level, requires_approval = "consequential", True
        elif re.search(r"\b(client portfolio|holdings|asset allocation|client sip)\b", text_low):
            domain, action_type, entities["tool"] = "boss_portfolio", "boss_portfolio", "boss_portfolio"
        elif re.search(r"\b(search client|find client|client profile|crm client|show client)\b", text_low):
            domain, action_type, entities["tool"] = "boss_crm", "boss_crm_search", "boss_crm_search"
        elif any(pat.search(text) for pat in self._RESEARCH_PATTERNS):
            domain = "research"
            action_type = "web_search"
            entities["tool"] = "web_search"
        elif any(pat.search(text) for pat in self._DATA_ANALYSIS_PATTERNS):
            domain = "data_analysis"
            action_type = "data_analysis"
            entities["tool"] = "file_processor"
        elif any(pat.search(text) for pat in self._DOCUMENT_PATTERNS):
            domain = "document"
            action_type = "document_workflow"
            entities["tool"] = "file_processor"
        elif any(pat.search(text) for pat in self._CREATIVE_PATTERNS):
            domain = "creative"
            action_type = "media_generate"
            entities["tool"] = "media_generate"
        elif any(pat.search(text) for pat in self._AUTOMATION_PATTERNS):
            domain = "automation"
            action_type = "workflow_automation"
            entities["tool"] = "reminder"
        elif any(w in text_low for w in ("open", "launch", "switch to", "close app")):
            domain = "desktop"
            action_type = "desktop_control"
            entities["tool"] = "computer_control"

        is_multi = bool(re.search(
            r"\b(and then|then|after that|first|second|inspect .* and .*|find .* and .*|login .* and .*)\b",
            text_low
        ))
        if domain in ("crm", "coding") or "inspect the crm" in text_low or "understand" in text_low:
            is_multi = True

        complexity = "multi_step" if is_multi else "simple"

        return ParsedIntent(
            raw_prompt=raw,
            resolved_prompt=text,
            primary_domain=domain,
            complexity=complexity,
            risk_level=risk_level,
            action_type=action_type,
            requires_approval=requires_approval,
            target_entities=entities,
            is_greeting=is_greeting,
        )
