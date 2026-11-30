# /// script
# requires-python = ">=3.14"
# dependencies = []
# ///

"""Publish Claude Code's cumulative status-line cost for the Pi footer."""

import json
import math
import os
import sys
import tempfile
from pathlib import Path


VERSION = 1
SOURCE = "claude-code-statusline"


def valid_cost(value: object) -> bool:
    return (
        not isinstance(value, bool)
        and isinstance(value, (int, float))
        and math.isfinite(value)
        and value >= 0
    )


def cumulative_cost(destination: Path, session_id: str, reported_cost: float) -> float:
    """Carry earlier same-session cost across a counter reset after compaction."""
    try:
        previous = json.loads(destination.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return reported_cost
    if (
        not isinstance(previous, dict)
        or previous.get("source") != SOURCE
        or previous.get("sessionId") != session_id
        or not valid_cost(previous.get("cost"))
    ):
        return reported_cost

    previous_total = float(previous["cost"])
    previous_reported = previous.get("reportedCost")
    if valid_cost(previous_reported):
        base = max(0.0, previous_total - float(previous_reported))
    else:
        # Older sidecars contain the last raw snapshot as their total.
        previous_reported = previous_total
        base = 0.0

    if reported_cost < previous_reported:
        base = previous_total
    return base + reported_cost


def main() -> None:
    usage_file = os.environ.get("PI_CLAUDE_USAGE_FILE")
    if not usage_file:
        return

    temporary = None
    try:
        payload = json.load(sys.stdin)
        session_id = payload.get("session_id")
        cost_data = payload.get("cost")
        cost = cost_data.get("total_cost_usd") if isinstance(cost_data, dict) else None
        if (
            not isinstance(session_id, str)
            or not session_id
            or isinstance(cost, bool)
            or not isinstance(cost, (int, float))
            or not math.isfinite(cost)
            or cost < 0
        ):
            return

        destination = Path(usage_file)
        destination.parent.mkdir(parents=True, exist_ok=True)
        tracked_cost = cumulative_cost(destination, session_id, cost)
        record = {
            "version": VERSION,
            "source": SOURCE,
            "estimated": True,
            "cost": tracked_cost,
            "reportedCost": cost,
            "costAvailable": True,
            "inputTokens": None,
            "outputTokens": None,
            "cacheReadTokens": None,
            "cacheWriteTokens": None,
            "sessionId": session_id,
        }
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=destination.parent,
            prefix=destination.name + ".tmp-",
            delete=False,
        ) as output:
            temporary = output.name
            json.dump(record, output, separators=(",", ":"))
            output.write("\n")
        os.replace(temporary, destination)
        temporary = None
    except Exception:
        # Status-line commands must not interfere with the interactive child.
        pass
    finally:
        if temporary is not None:
            try:
                os.unlink(temporary)
            except OSError:
                pass


if __name__ == "__main__":
    main()
