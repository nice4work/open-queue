---
description: Control message queue mode (hold/immediate/status/file)
---
Arguments: $ARGUMENTS

Parse arguments and call the queue tool:
- If arguments start with "file ", you MUST call the queue tool with BOTH action="file" AND path="<extracted_path>". Never omit the path parameter.
- If arguments are "hold", "immediate", or "status", call queue tool with action="<arguments>"
- If empty, call queue tool with action="status"

After calling action="file", the tool returns a summary like "Parsed X tasks, queued Y pending tasks". Display this result to the user. The plugin will automatically process each queued task when the session becomes idle.

Note: paths starting with "#" are workspace-relative shortcuts handled by the plugin.
Only change queue mode when the user explicitly asks.
