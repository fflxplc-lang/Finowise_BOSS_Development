"""Current device location using Windows Location Services."""
import asyncio
from datetime import datetime


async def _read_windows_location():
    from winrt.windows.devices.geolocation import Geolocator

    locator = Geolocator()
    position = await asyncio.wait_for(
        locator.get_geoposition_async(),
        timeout=20
    )
    coords = position.coordinate.point.position

    return {
        "available": True,
        "latitude": float(coords.latitude),
        "longitude": float(coords.longitude),
        "accuracy": float(position.coordinate.accuracy),
        "timezone": datetime.now().astimezone().tzname() or "Local time",
        "source": "Windows Location Services",
    }


def get_live_location():
    try:
        return asyncio.run(_read_windows_location())
    except Exception as exc:
        return {
            "available": False,
            "error": f"{type(exc).__name__}: {exc}",
            "source": "Windows Location Services",
        }


def location_finder(parameters=None, player=None, session_memory=None, speak=None):
    loc = get_live_location()

    if not loc.get("available"):
        return (
            "Boss, Windows could not provide your current location. "
            "Please check Location Services and try again. "
            f"Details: {loc.get('error', 'Unknown error')}"
        )

    report = (
        "Boss, your current device location is available.\n"
        f"Latitude: {loc['latitude']:.6f}\n"
        f"Longitude: {loc['longitude']:.6f}\n"
        f"Accuracy: approximately {loc['accuracy']:.0f} metres\n"
        f"Source: {loc['source']}\n"
        f"Local timezone: {loc['timezone']}"
    )

    if player:
        try:
            player.write_log("[Location] Current device location detected.")
        except Exception:
            pass

    print("[Location] Current device location detected.")
    return report


TOOL = {
    "name": "get_exact_location",
    "description": (
        "Gets the user's current device location using Windows Location Services. "
        "Use this when the user asks where they are or asks for current location details. "
        "Do not substitute a saved home or village location if detection fails."
    ),
    "parameters": {
        "type": "OBJECT",
        "properties": {
            "query": {
                "type": "STRING",
                "description": "Optional location query."
            }
        },
        "required": []
    },
    "handler": location_finder,
}
