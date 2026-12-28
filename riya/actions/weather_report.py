"""Weather report using Open-Meteo and the current Windows device location."""
import json
import urllib.parse
import urllib.request

from actions.location_finder import get_live_location


WEATHER_CODES = {
    0: "Clear sky",
    1: "Mainly clear",
    2: "Partly cloudy",
    3: "Overcast",
    45: "Fog",
    48: "Depositing rime fog",
    51: "Light drizzle",
    53: "Moderate drizzle",
    55: "Dense drizzle",
    56: "Freezing drizzle",
    57: "Dense freezing drizzle",
    61: "Slight rain",
    63: "Moderate rain",
    65: "Heavy rain",
    66: "Freezing rain",
    67: "Heavy freezing rain",
    71: "Slight snow",
    73: "Moderate snow",
    75: "Heavy snow",
    77: "Snow grains",
    80: "Slight rain showers",
    81: "Moderate rain showers",
    82: "Violent rain showers",
    85: "Slight snow showers",
    86: "Heavy snow showers",
    95: "Thunderstorm",
    96: "Thunderstorm with hail",
    99: "Thunderstorm with heavy hail",
}


def _get_json(url):
    request = urllib.request.Request(
        url,
        headers={"User-Agent": "RiyaAssistant/1.0"}
    )
    with urllib.request.urlopen(request, timeout=12) as response:
        return json.loads(response.read().decode("utf-8"))


def _coordinates_for_city(city):
    query = urllib.parse.urlencode({
        "name": city,
        "count": 1,
        "language": "en",
        "format": "json",
    })
    data = _get_json("https://geocoding-api.open-meteo.com/v1/search?" + query)
    results = data.get("results") or []
    if not results:
        raise ValueError(f"Could not find the requested city: {city}")
    item = results[0]
    label = ", ".join(
        part for part in (item.get("name"), item.get("admin1"), item.get("country"))
        if part
    )
    return float(item["latitude"]), float(item["longitude"]), label


def weather_action(parameters=None, player=None, session_memory=None):
    params = parameters or {}
    city = params.get("city")
    when = str(params.get("time") or "today").strip()

    try:
        if isinstance(city, str) and city.strip():
            latitude, longitude, place_label = _coordinates_for_city(city.strip())
        else:
            location = get_live_location()
            if not location.get("available"):
                return (
                    "Boss, I could not detect your current device location, "
                    "so I cannot give a reliable local weather report. "
                    "Please check Windows Location Services. "
                    f"Details: {location.get('error', 'Unknown error')}"
                )
            latitude = location["latitude"]
            longitude = location["longitude"]
            place_label = "your current device location"

        query = urllib.parse.urlencode({
            "latitude": latitude,
            "longitude": longitude,
            "current": (
                "temperature_2m,relative_humidity_2m,apparent_temperature,"
                "is_day,precipitation,rain,weather_code,wind_speed_10m"
            ),
            "daily": (
                "temperature_2m_max,temperature_2m_min,"
                "precipitation_probability_max,sunrise,sunset"
            ),
            "forecast_days": 1,
            "timezone": "auto",
        })

        data = _get_json("https://api.open-meteo.com/v1/forecast?" + query)
        current = data["current"]
        daily = data["daily"]
        code = int(current.get("weather_code", -1))
        condition = WEATHER_CODES.get(code, "Condition unavailable")

        report_lines = [
            f"Weather for {place_label} ({when})",
            f"Condition: {condition}",
            f"Temperature: {current.get('temperature_2m')} ?C",
            f"Feels like: {current.get('apparent_temperature')} ?C",
            f"Humidity: {current.get('relative_humidity_2m')}%",
            f"Wind speed: {current.get('wind_speed_10m')} km/h",
            f"Rain: {current.get('rain', current.get('precipitation', 0))} mm",
            f"Today's high: {daily['temperature_2m_max'][0]} ?C",
            f"Today's low: {daily['temperature_2m_min'][0]} ?C",
            f"Maximum rain probability: {daily['precipitation_probability_max'][0]}%",
            f"Sunrise: {daily['sunrise'][0]}",
            f"Sunset: {daily['sunset'][0]}",
            f"Updated: {current.get('time', 'time unavailable')}",
            "Source: Open-Meteo",
        ]
        message = "\n".join(report_lines)

        print("[Weather] Current weather report retrieved.")
        if player:
            try:
                player.write_log("[Weather] Current weather report retrieved.")
            except Exception:
                pass

        if session_memory:
            try:
                session_memory.set_last_search(
                    query=f"Weather for {place_label}",
                    response=message
                )
            except Exception:
                pass

        return message

    except Exception as exc:
        message = (
            "Boss, I could not retrieve the weather right now. "
            f"Reason: {type(exc).__name__}: {exc}"
        )
        print("[Weather]", message)
        return message


TOOL = {
    "name": "weather_report",
    "description": (
        "Gets current weather and today's forecast. "
        "If no city is specified, use the user's current Windows device location. "
        "Do not open a browser."
    ),
    "parameters": {
        "type": "OBJECT",
        "properties": {
            "city": {
                "type": "STRING",
                "description": "Optional city. Leave empty to use current device location."
            },
            "time": {
                "type": "STRING",
                "description": "Optional forecast day, default today."
            }
        },
        "required": []
    },
    "handler": weather_action,
}
