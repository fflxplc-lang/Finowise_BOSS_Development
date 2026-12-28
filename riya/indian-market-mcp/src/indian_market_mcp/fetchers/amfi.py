"""AMFI (Association of Mutual Funds in India) data fetcher."""

import logging
import re
from datetime import date, datetime
from decimal import Decimal, InvalidOperation
from typing import Optional
import httpx

from ..config import get_settings
from ..models import MutualFundNAV, MutualFundScheme
from .base import BaseFetcher

logger = logging.getLogger(__name__)
settings = get_settings()


class AMFIFetcher(BaseFetcher):
    """Fetcher for AMFI mutual fund data."""

    # AMFI base URLs (portal serves the spages files directly without redirect)
    BASE_URLS = [
        "https://portal.amfiindia.com",
        "https://www.amfiindia.com",
    ]

    # Active AMFI text feeds (NAVLatest.txt and SchemeMaster.txt now return 404)
    NAV_ALL_PATHS = ["spages/NAVAll.txt", "spages/NAVOpen.txt"]

    HEADERS = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        "Accept": "text/plain, */*",
    }

    def __init__(self, cache_ttl: Optional[int] = None):
        super().__init__(cache_ttl)
        self._scheme_master_cache: Optional[list[MutualFundScheme]] = None

    @property
    def rate_limit(self) -> int:
        return settings.amfi_rate_limit

    @property
    def source_name(self) -> str:
        return "AMFI"

    async def _get_text(self, url: str) -> str:
        """GET request returning text."""
        response = await self._rate_limited_request("GET", url, headers=self.HEADERS, follow_redirects=True)
        return response.text

    async def _discover_amfi_urls(self) -> list[str]:
        """Scrape AMFI homepage as a last-resort fallback to discover NAV text links."""
        discovered: list[str] = []
        for base in self.BASE_URLS:
            try:
                logger.info(f"[AMFI] Discovering URLs from {base}")
                resp = await self.client.get(base, headers=self.HEADERS, follow_redirects=True, timeout=30.0)
                links = re.findall(r'href=["\']([^"\']*?(?:NAV|nav)[^"\']*?\.txt)["\']', resp.text, re.IGNORECASE)
                for link in links:
                    full_url = link if link.startswith("http") else f"{base}/{link.lstrip('/')}"
                    if full_url not in discovered:
                        discovered.append(full_url)
            except Exception as e:
                logger.warning(f"[AMFI] Failed to discover from {base}: {e}")
        return discovered

    def _build_fallback_urls(self, path_list: list[str]) -> list[str]:
        """Build full URLs from base URLs and paths."""
        urls = []
        for path in path_list:
            for base in self.BASE_URLS:
                urls.append(f"{base}/{path}")
        return urls

    async def _get_text_with_fallback(self, primary_paths: list[str]) -> str:
        """Try known active AMFI URLs first, then homepage discovery if needed."""
        fallback_urls = self._build_fallback_urls(primary_paths)
        last_error: Optional[Exception] = None

        for url in fallback_urls:
            try:
                logger.info(f"[AMFI] Fetching {url}")
                return await self._get_text(url)
            except httpx.HTTPStatusError as e:
                if e.response.status_code == 404:
                    logger.debug(f"[AMFI] 404 for {url}, trying next...")
                    last_error = e
                    continue
                raise
            except Exception as e:
                logger.debug(f"[AMFI] Error for {url}: {e}, trying next...")
                last_error = e
                continue

        for url in await self._discover_amfi_urls():
            try:
                logger.info(f"[AMFI] Trying discovered URL: {url}")
                return await self._get_text(url)
            except Exception as e:
                logger.debug(f"[AMFI] Discovered URL failed: {url} - {e}")
                last_error = e

        raise last_error or RuntimeError("All AMFI URLs failed")

    # ===== Raw NAV Text (shared cache) =====

    async def _fetch_nav_text(self) -> str:
        """Fetch and cache the raw NAVAll.txt payload."""
        cache_key = self._get_cache_key("nav_raw_text")
        return await self.get_cached_or_fetch(
            cache_key,
            self._get_text_with_fallback,
            self.NAV_ALL_PATHS,
        )

    # ===== Parsing Helpers =====

    @staticmethod
    def _clean_isin(value: str) -> Optional[str]:
        val = value.strip()
        return val if val and val != "-" else None

    @staticmethod
    def _parse_header_type_category(line: str) -> tuple[str, str]:
        """Parse 'Open Ended Schemes(Debt Scheme - Banking and PSU Fund)'."""
        if "(" in line and line.endswith(")"):
            scheme_type, rest = line.split("(", 1)
            return scheme_type.strip(), rest[:-1].strip()
        return line.strip(), ""

    def _parse_date(self, date_str: str) -> Optional[date]:
        """Parse date in various formats."""
        formats = ["%d-%b-%Y", "%d/%m/%Y", "%Y-%m-%d", "%d-%m-%Y"]
        for fmt in formats:
            try:
                return datetime.strptime(date_str.strip(), fmt).date()
            except ValueError:
                continue
        return None

    def _parse_nav_data(self, text: str) -> list[MutualFundNAV]:
        """Parse AMFI NAVAll.txt (supports current 8-column and legacy 6-column formats).

        Current 8-column format:
            Scheme Code;ISIN Div Payout/ ISIN Growth;ISIN Div Reinvestment;
            Scheme Name;Plan;Option;Net Asset Value;Date

        Legacy 6-column format:
            Scheme Code;ISIN Div Payout/ ISIN Growth;ISIN Div Reinvestment;
            Scheme Name;Net Asset Value;Date

        Category headers (e.g. 'Open Ended Schemes(...)') and fund house names
        appear as standalone lines without semicolons.
        """
        navs: list[MutualFundNAV] = []
        current_type: Optional[str] = None
        current_category: Optional[str] = None
        current_fund_house: Optional[str] = None

        for raw_line in text.splitlines():
            line = raw_line.strip()
            if not line or line.startswith("Scheme Code"):
                continue

            if ";" not in line:
                if "Schemes(" in line or "Schemes (" in line:
                    current_type, current_category = self._parse_header_type_category(line)
                else:
                    current_fund_house = line
                continue

            parts = [p.strip() for p in line.split(";")]
            if len(parts) < 6:
                continue

            try:
                scheme_code = parts[0]
                isin_growth = self._clean_isin(parts[1])
                isin_dividend = self._clean_isin(parts[2])
                base_name = parts[3]

                if len(parts) >= 8:
                    plan = parts[4]
                    option = parts[5]
                    nav_str = parts[6]
                    date_str = parts[7]
                    scheme_name = " - ".join(p for p in (base_name, plan, option) if p and p != "-")
                else:
                    nav_str = parts[4]
                    date_str = parts[5]
                    scheme_name = base_name

                if not nav_str or nav_str.upper() in ("-", "N.A.", "NA"):
                    continue

                nav_val = Decimal(nav_str)
                nav_date = self._parse_date(date_str) or date.today()

                navs.append(MutualFundNAV(
                    scheme_code=scheme_code,
                    scheme_name=scheme_name,
                    isin_growth=isin_growth,
                    isin_dividend=isin_dividend,
                    nav=nav_val,
                    nav_date=nav_date,
                    fund_house=current_fund_house,
                    scheme_type=current_type,
                    scheme_category=current_category,
                ))
            except (InvalidOperation, ValueError) as e:
                logger.debug(f"[AMFI] Failed to parse NAV line '{line[:80]}': {e}")
                continue

        logger.info(f"[AMFI] Parsed {len(navs)} NAV records")
        return navs

    # ===== Scheme Master (Metadata derived from NAVAll.txt) =====

    async def get_scheme_master(self) -> list[MutualFundScheme]:
        """Get all scheme metadata derived from AMFI NAVAll.txt."""
        cache_key = self._get_cache_key("scheme_master")

        async def _fetch():
            navs = await self.get_all_navs()
            schemes = [
                MutualFundScheme(
                    scheme_code=n.scheme_code,
                    scheme_name=n.scheme_name,
                    isin_growth=n.isin_growth,
                    isin_dividend=n.isin_dividend,
                    fund_house=n.fund_house or "Unknown",
                    scheme_type=n.scheme_type or "",
                    scheme_category=n.scheme_category or "",
                    launch_date=None,
                    nav_date=n.nav_date,
                    nav=n.nav,
                )
                for n in navs
            ]
            logger.info(f"[AMFI] Built {len(schemes)} scheme records from NAVAll.txt")
            return schemes

        return await self.get_cached_or_fetch(cache_key, _fetch)

    # ===== NAV Data =====

    async def get_all_navs(self) -> list[MutualFundNAV]:
        """Get NAVs for all schemes."""
        cache_key = self._get_cache_key("nav_all")

        async def _fetch():
            text = await self._fetch_nav_text()
            return self._parse_nav_data(text)

        return await self.get_cached_or_fetch(cache_key, _fetch)

    async def get_latest_navs(self) -> list[MutualFundNAV]:
        """Get latest NAVs (sourced from NAVAll.txt since NAVLatest.txt is retired)."""
        return await self.get_all_navs()

    # ===== Search & Filter =====

    async def search_funds(self, query: str, limit: int = 50) -> list[MutualFundScheme]:
        """Search funds by name, code, fund house, or ISIN."""
        schemes = await self.get_scheme_master()
        query_lower = query.lower()

        results = []
        for scheme in schemes:
            if (
                query_lower in scheme.scheme_name.lower()
                or query_lower in scheme.scheme_code.lower()
                or query_lower in scheme.fund_house.lower()
                or (scheme.isin_growth and query_lower in scheme.isin_growth.lower())
                or (scheme.isin_dividend and query_lower in scheme.isin_dividend.lower())
            ):
                results.append(scheme)
                if len(results) >= limit:
                    break

        return results

    async def get_fund_by_code(self, scheme_code: str) -> Optional[MutualFundScheme]:
        """Get fund by scheme code."""
        schemes = await self.get_scheme_master()
        for scheme in schemes:
            if scheme.scheme_code == scheme_code:
                return scheme
        return None

    async def get_fund_by_isin(self, isin: str) -> Optional[MutualFundScheme]:
        """Get fund by ISIN."""
        schemes = await self.get_scheme_master()
        isin = isin.upper()
        for scheme in schemes:
            if scheme.isin_growth == isin or scheme.isin_dividend == isin:
                return scheme
        return None

    async def get_funds_by_house(self, fund_house: str) -> list[MutualFundScheme]:
        """Get all funds from a fund house."""
        schemes = await self.get_scheme_master()
        fund_house_lower = fund_house.lower()
        return [s for s in schemes if fund_house_lower in s.fund_house.lower()]

    async def get_funds_by_category(self, category: str) -> list[MutualFundScheme]:
        """Get all funds in a category."""
        schemes = await self.get_scheme_master()
        category_lower = category.lower()
        return [s for s in schemes if category_lower in s.scheme_category.lower()]

    async def get_nav_for_fund(self, scheme_code: str) -> Optional[MutualFundNAV]:
        """Get latest NAV for a specific fund."""
        navs = await self.get_latest_navs()
        for nav in navs:
            if nav.scheme_code == scheme_code:
                return nav
        return None

    async def get_navs_for_funds(self, scheme_codes: list[str]) -> dict[str, MutualFundNAV]:
        """Get NAVs for multiple funds."""
        navs = await self.get_latest_navs()
        result = {}
        for nav in navs:
            if nav.scheme_code in scheme_codes:
                result[nav.scheme_code] = nav
        return result
