"""
security/threat_engine.py — AI Email Threat Detection Engine for RIYA.
Analyzes emails for phishing, BEC, credential theft, typosquatting, SPF/DKIM/DMARC spoofing,
and malicious attachments with 5-tier classification (SAFE, LOW RISK, MEDIUM RISK, HIGH RISK, CRITICAL).
"""

import re
import urllib.parse
from typing import Dict, Any, List, Optional
from datetime import datetime
from enum import Enum


class ThreatTier(str, Enum):
    SAFE = "SAFE"
    LOW_RISK = "LOW RISK"
    MEDIUM_RISK = "MEDIUM RISK"
    HIGH_RISK = "HIGH RISK"
    CRITICAL = "CRITICAL"


class ThreatCategory(str, Enum):
    CLEAN = "Clean"
    PHISHING = "Phishing"
    CREDENTIAL_HARVESTING = "Credential Harvesting"
    BUSINESS_EMAIL_COMPROMISE = "Business Email Compromise (BEC)"
    IMPERSONATION = "Sender Impersonation / Typosquatting"
    MALICIOUS_ATTACHMENT = "Malicious Attachment"
    SPAM_SCAM = "Spam / Advance Fee Scam"
    SUSPICIOUS_LINKS = "Suspicious URLs"


# Well-known brands frequently targeted by typosquatting / spoofing
KNOWN_BRANDS = [
    "google", "paypal", "microsoft", "amazon", "apple", "netflix",
    "facebook", "instagram", "chase", "bankofamerica", "wells fargo",
    "dropbox", "linkedin", "irs", "dhl", "fedex", "ups"
]

# High-risk executable & script extensions
DANGEROUS_EXTENSIONS = {
    ".exe", ".scr", ".bat", ".cmd", ".vbs", ".js", ".jse", ".wsf",
    ".hta", ".ps1", ".msi", ".iso", ".jar", ".com", ".pif", ".cpl"
}

# Macro-enabled office extensions
MACRO_EXTENSIONS = {
    ".docm", ".xlsm", ".pptm", ".dotm", ".xltm", ".potm"
}

# Regex patterns for social engineering / urgency / financial theft
URGENCY_REGEX = re.compile(
    r"\b(urgent|immediate action required|account suspended|verify your identity|unauthorized activity|"
    r"security alert|critical update|within 24 hours|suspended within 24|immediate payment|wire transfer)\b",
    re.IGNORECASE
)

CREDENTIAL_REGEX = re.compile(
    r"\b(click here to login|reset your password|enter your credentials|verify your password|"
    r"confirm account details|update your billing information|re-enter your card)\b",
    re.IGNORECASE
)

PAYMENT_REGEX = re.compile(
    r"\b(wire transfer|bank account details|gift card|crypto|bitcoin|send payment|invoice overdue|"
    r"direct deposit|payroll update)\b",
    re.IGNORECASE
)


def _check_typosquatting(domain: str) -> Optional[str]:
    """Detect visual similarity or brand imitation in sender domain (e.g., paypa1, g00gle, micr0soft)."""
    clean_domain = domain.lower()
    # Normalize lookalikes: 1->l, 0->o, vv->w, rn->m
    normalized = clean_domain.replace("1", "l").replace("0", "o").replace("vv", "w").replace("rn", "m")
    for brand in KNOWN_BRANDS:
        # If the domain contains the brand name normalized, but is NOT the official domain
        if brand in normalized:
            # Check official domain whitelist
            official = [f"{brand}.com", f"{brand}.net", f"{brand}.org", f"{brand}.co.in", f"{brand}.in"]
            if not any(clean_domain == off or clean_domain.endswith("." + off) for off in official):
                return f"Impersonating brand '{brand}' in domain '{clean_domain}'"
    return None


def _extract_domain(email_str: str) -> str:
    """Extract domain portion from email address string."""
    m = re.search(r"@([A-Za-z0-9.\-_]+)", email_str)
    return m.group(1).lower() if m else ""


class EmailThreatEngine:
    """Core analysis engine evaluating email headers, body content, attachments, and URLs."""

    def analyze_email(self, email_data: Dict[str, Any]) -> Dict[str, Any]:
        """
        Evaluate single email message object.
        Expected keys in email_data:
          - id or message_id: str
          - sender: str (e.g. "Google Security <alert@g00gle.com>")
          - recipient: str
          - subject: str
          - body: str
          - snippet: str
          - headers: Dict[str, str] (e.g. Authentication-Results, Received-SPF, DKIM-Signature)
          - attachments: List[Dict[str, Any]] (e.g. [{'filename': 'invoice.pdf.exe', 'size': 1234}])
          - links: List[str]
          - is_known_contact: bool
        """
        subject = email_data.get("subject", "")
        sender = email_data.get("sender", "")
        body = email_data.get("body", "") or email_data.get("snippet", "")
        headers = email_data.get("headers", {})
        attachments = email_data.get("attachments", [])
        links = email_data.get("links", [])
        is_known = email_data.get("is_known_contact", False)

        risk_score = 0
        reasons: List[str] = []
        evidence: List[str] = []
        categories: List[ThreatCategory] = []

        sender_domain = _extract_domain(sender)

        # 1. Authentication signals (SPF, DKIM, DMARC)
        auth_results = headers.get("Authentication-Results", "").lower()
        received_spf = headers.get("Received-SPF", "").lower()

        spf_fail = "spf=fail" in auth_results or "fail" in received_spf
        dkim_fail = "dkim=fail" in auth_results
        dmarc_fail = "dmarc=fail" in auth_results

        if dmarc_fail:
            risk_score += 40
            reasons.append("DMARC verification failed — sender domain is likely spoofed.")
            evidence.append("Header DMARC status: FAIL")
            categories.append(ThreatCategory.IMPERSONATION)
        elif spf_fail:
            risk_score += 25
            reasons.append("SPF check failed — originating server is not authorized to send for this domain.")
            evidence.append("Header SPF status: FAIL")
        if dkim_fail:
            risk_score += 20
            reasons.append("DKIM cryptographic signature verification failed.")
            evidence.append("Header DKIM status: FAIL")

        # 2. Typosquatting / Brand Impersonation in Sender
        typo_alert = _check_typosquatting(sender_domain)
        if typo_alert:
            risk_score += 45
            reasons.append(f"Sender domain typosquatting detected: {typo_alert}.")
            evidence.append(f"Sender: {sender}")
            categories.append(ThreatCategory.IMPERSONATION)

        # Check display name spoofing (e.g., display name says "Google Support" but sender is "support@gmail-xyz.biz")
        for brand in KNOWN_BRANDS:
            if brand in sender.lower() and brand not in sender_domain:
                risk_score += 35
                reasons.append(f"Display name references '{brand}' while domain is '{sender_domain}'.")
                evidence.append(f"Display Name vs Domain mismatch: {sender}")
                categories.append(ThreatCategory.IMPERSONATION)
                break

        # 3. Urgency & Social Engineering Patterns
        urgency_matches = URGENCY_REGEX.findall(subject + " " + body)
        if urgency_matches:
            risk_score += 15
            reasons.append("High-pressure urgency language detected designed to induce panic.")
            evidence.append(f"Urgency phrases: {', '.join(set(urgency_matches[:3]))}")

        # 4. Credential Harvesting Patterns
        cred_matches = CREDENTIAL_REGEX.findall(body)
        if cred_matches:
            risk_score += 30
            reasons.append("Suspicious credential harvesting or password verification prompts detected.")
            evidence.append(f"Credential keywords: {', '.join(set(cred_matches[:3]))}")
            categories.append(ThreatCategory.CREDENTIAL_HARVESTING)

        # 5. Financial / BEC (Business Email Compromise)
        payment_matches = PAYMENT_REGEX.findall(subject + " " + body)
        if payment_matches:
            risk_score += 20
            reasons.append("Unsolicited payment, wire transfer, or payroll modification request.")
            evidence.append(f"Financial terms: {', '.join(set(payment_matches[:3]))}")
            categories.append(ThreatCategory.BUSINESS_EMAIL_COMPROMISE)

        # 6. Malicious Attachment Detection
        for att in attachments:
            fname = att.get("filename", "").lower()
            # Double extension check (e.g., document.pdf.exe)
            parts = fname.split(".")
            if len(parts) > 2 and f".{parts[-1]}" in DANGEROUS_EXTENSIONS:
                risk_score += 75
                reasons.append(f"Deceptive double extension executable attachment: '{fname}'.")
                evidence.append(f"Attachment: {fname}")
                categories.append(ThreatCategory.MALICIOUS_ATTACHMENT)
            elif any(fname.endswith(ext) for ext in DANGEROUS_EXTENSIONS):
                risk_score += 65
                reasons.append(f"Dangerous executable/script attachment: '{fname}'.")
                evidence.append(f"Attachment: {fname}")
                categories.append(ThreatCategory.MALICIOUS_ATTACHMENT)
            elif any(fname.endswith(ext) for ext in MACRO_EXTENSIONS):
                risk_score += 35
                reasons.append(f"Macro-enabled office document attachment: '{fname}'.")
                evidence.append(f"Attachment: {fname}")
                categories.append(ThreatCategory.MALICIOUS_ATTACHMENT)

        # 7. URL and Link Analysis
        for link in links:
            parsed = urllib.parse.urlparse(link)
            netloc = parsed.netloc.lower()
            # Check for IP address in host
            if re.match(r"^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}", netloc):
                risk_score += 30
                reasons.append(f"Bare IP address in URL link: {link}.")
                evidence.append(f"URL: {link}")
                categories.append(ThreatCategory.SUSPICIOUS_LINKS)
            # Check typosquatting in link domains
            link_typo = _check_typosquatting(netloc)
            if link_typo:
                risk_score += 35
                reasons.append(f"Deceptive link typosquatting brand: {link_typo}.")
                evidence.append(f"URL: {link}")
                categories.append(ThreatCategory.PHISHING)

        # 8. Unknown sender policy:
        # If sender is unknown but has no malicious indicators, DO NOT classify as threat.
        if not is_known and risk_score == 0:
            risk_score = 5
            reasons.append("First-time sender (no prior history), but all security checks passed cleanly.")

        # Cap risk score at 100
        risk_score = min(100, max(0, risk_score))

        # Assign tier
        if risk_score >= 81:
            tier = ThreatTier.CRITICAL
            recommended_action = "Block sender immediately, quarantine message, and do not click any links or attachments."
        elif risk_score >= 61:
            tier = ThreatTier.HIGH_RISK
            recommended_action = "Treat as dangerous phishing attempt. Flag for security review and quarantine."
        elif risk_score >= 41:
            tier = ThreatTier.MEDIUM_RISK
            recommended_action = "Exercise caution. Verify sender via secondary channel before taking any requested action."
        elif risk_score >= 21:
            tier = ThreatTier.LOW_RISK
            recommended_action = "Standard promotional/external email. Review normally."
        else:
            tier = ThreatTier.SAFE
            recommended_action = "Email verified legitimate. No security actions required."

        primary_category = categories[0].value if categories else (ThreatCategory.CLEAN.value if tier == ThreatTier.SAFE else ThreatCategory.SPAM_SCAM.value)

        return {
            "message_id": email_data.get("id") or email_data.get("message_id", ""),
            "subject": subject,
            "sender": sender,
            "recipient": email_data.get("recipient", ""),
            "threat_category": primary_category,
            "risk_score": risk_score,
            "risk_tier": tier.value,
            "reasons": reasons if reasons else ["Clean email, no threat vectors detected."],
            "evidence": evidence,
            "recommended_action": recommended_action,
            "headers_analysis": {
                "spf_pass": not spf_fail,
                "dkim_pass": not dkim_fail,
                "dmarc_pass": not dmarc_fail
            },
            "detected_at": datetime.utcnow().isoformat()
        }


_THREAT_ENGINE: Optional[EmailThreatEngine] = None

def get_threat_engine() -> EmailThreatEngine:
    global _THREAT_ENGINE
    if _THREAT_ENGINE is None:
        _THREAT_ENGINE = EmailThreatEngine()
    return _THREAT_ENGINE
