---
name: aha
description: Open the AHA task panel or delegate a focused task to an installed local Agent.
---

# AHA

With no task, call `open_task_panel`. Pass the current workspace and native conversation ID if the host supplies them. On a text-only host, use the AHA task tools and report the available operations.

With a task, call `aha_list_agents` to identify the worker and approved workspace. Use `aha_delegate` with a fresh request ID and the current conversation ID, or a stable ID for this conversation when the host cannot supply one. Reuse the request ID on retries. Send only the task and necessary context.

Report the returned task ID and state. Use `open_task_panel` with the task ID to show the new task in the desktop conversation. When asked for the result, use `aha_task_wait` and `aha_task_result`. Surface pending user approvals and report the actual terminal state.
