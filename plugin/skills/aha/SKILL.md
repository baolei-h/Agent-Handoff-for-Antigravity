---
name: aha
description: Open the AHA task panel or delegate a focused task to an installed local Agent.
---

# AHA

With no task, your first action is to call the AHA tool named exactly `open_task_panel`. In Antigravity it may be exposed as `mcp_agent-handoff_hub_open_task_panel`. Pass the current workspace and native conversation ID if the host supplies them. On a text-only host, report the operations returned by that tool.

With a task, call `aha_list_agents` to identify the worker and approved workspace. Use `aha_delegate` with a fresh request ID and the current conversation ID, or a stable ID for this conversation when the host cannot supply one. Reuse the request ID on retries. Send only the task and necessary context. Leave the model, thinking effort and permission mode unset to inherit the worker's saved delegation defaults. Pass a specific model or effort when the user requests it. Pass a permission override only to narrow authorization for the current task.

Report the returned task ID and state. Use `open_task_panel` with the task ID to show the new task in the desktop conversation. When asked for the result, use `aha_task_wait` and `aha_task_result`. Surface pending user approvals and report the actual terminal state.

For multiple analysts or an implement → review → verify request, use `aha_run_start`. Pass one analyst entry per requested worker, including repeated CodeBuddy IDs. If all workers analyze one Git workspace, leave every analyst directory unset so AHA creates independent copies inside the approved root. The limit counts distinct Agent IDs, and a single Agent ID can run many jobs in different directories. Each node uses the same default and override rules as a single task. Use `aha_run_status` to track the collaboration, `aha_run_retry` for a failed node, and `aha_run_cancel` to stop the group. In the desktop conversation pass the returned run ID to `open_task_panel`.
