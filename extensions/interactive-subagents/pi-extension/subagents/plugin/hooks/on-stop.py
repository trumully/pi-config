# /// script
# requires-python = ">=3.14"
# dependencies = []
# ///

import json
import os
import sys
from pathlib import Path


def main() -> None:
    sentinel_path = os.environ.get("PI_CLAUDE_SENTINEL")
    if not sentinel_path:
        return

    try:
        payload = json.load(sys.stdin)
        if payload.get("stop_hook_active"):
            return

        transcript_path = payload.get("transcript_path")
        if not isinstance(transcript_path, str) or not Path(transcript_path).is_file():
            return

        sentinel = Path(sentinel_path)
        sentinel.with_name(sentinel.name + ".transcript").write_text(
            transcript_path + "\n", encoding="utf-8"
        )

        user_message_count = 0
        with open(transcript_path, encoding="utf-8") as transcript:
            for line in transcript:
                try:
                    entry = json.loads(line)
                except json.JSONDecodeError:
                    continue
                content = entry.get("message", {}).get("content")
                if entry.get("type") == "user" and isinstance(content, str):
                    user_message_count += 1

        pending_path = os.environ.get("PI_CLAUDE_PENDING_FILE") or sentinel_path + ".pending"
        if Path(pending_path).exists():
            return

        if os.environ.get("PI_CLAUDE_AUTO_EXIT") == "1" or user_message_count == 1:
            result = payload.get("last_assistant_message")
            if not isinstance(result, str):
                result = ""
            sentinel.write_text(result + "\n", encoding="utf-8")
    except Exception as error:
        print(f"[interactive-subagents] Stop hook failed: {error}", file=sys.stderr)


if __name__ == "__main__":
    main()
