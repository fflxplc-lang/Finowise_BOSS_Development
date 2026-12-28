"""Configuration management for Indian Market MCP Server."""

import os
from functools import lru_cache
from typing import Optional
from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Application settings loaded from environment variables."""

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        case_sensitive=False,
        extra="ignore",
    )

    # API Keys
    alpha_vantage_api_key: Optional[str] = Field(
        default=None, alias="ALPHA_VANTAGE_API_KEY"
    )

    # Server Settings
    mcp_server_name: str = Field(default="indian-market-mcp", alias="MCP_SERVER_NAME")
    mcp_server_version: str = Field(default="0.1.0", alias="MCP_SERVER_VERSION")
    log_level: str = Field(default="INFO", alias="LOG_LEVEL")

    # Cache & Request Settings
    cache_ttl_seconds: int = Field(default=300, alias="CACHE_TTL_SECONDS")
    request_timeout_seconds: int = Field(default=30, alias="REQUEST_TIMEOUT_SECONDS")
    max_retries: int = Field(default=3, alias="MAX_RETRIES")

    # Redis (optional)
    redis_url: Optional[str] = Field(default=None, alias="REDIS_URL")

    # Rate Limiting (requests per minute)
    nse_rate_limit: int = 60
    amfi_rate_limit: int = 30
    alpha_vantage_rate_limit: int = 5  # Free tier: 5/min, 25/day
    yfinance_rate_limit: int = 100


@lru_cache
def get_settings() -> Settings:
    """Get cached settings instance."""
    return Settings()