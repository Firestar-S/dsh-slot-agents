# Slot Agents

[中文](README.md) · [Author’s note (Chinese)](README.md#写在前面) · [GitHub](https://github.com/Firestar-S/dsh-slot-agents) · [MIT](LICENSE)

**Define a team once and reuse it across tasks.** Slot Agents is an independent plugin for DeepSeek Harness (DSH) by [Firestar-S](https://github.com/Firestar-S). It is not affiliated with or endorsed by DeepSeek.

For example, a release team can split documentation checks between two agents while a reviewer checks the plan and the evidence. You give the Coordinator a goal, then follow the work and respond to requests in the **Slot Agents** tab.

## Install

Target: DSH `0.4.0-rc.2` with Node.js `24.22.3` or later, subject to DSH’s own requirements. The dashboard requires DSH Web. Choose **one** command and replace `demo` with your profile name.

```sh
# From a downloaded release archive
dsh plugin --profile demo add ./dsh-slot-agents-0.12.0.tgz

# From a local checkout
dsh plugin --profile demo add /absolute/path/to/dsh-slot-agents
```

Start or restart DSH and confirm that the plugin is enabled under **Plugins**.

## Working set and documents

The board groups related work into topics. Settled work can sleep and idle teams can retire without accepting results. Search all work to find past tasks, pin a task to keep it on the board, or correct its topic in the detail view. The Coordinator can retrieve up to three short summaries from this root; these are context, not instructions or approvals. Markdown documents can be imported, reviewed and exported from the asset workspace or the [CLI](docs/DOCUMENTS-CLI.md).

## Optional: two independent readings

From the package directory run `node scripts/seed-parallel-read.mjs --destination-library /path/to/workspace/library` to preview, then add `--apply` to publish the two example modules. Ask the Coordinator to use `parallel-read` with the exact text in `inputs.material`. Both readers receive the same inline text in fresh read-only sessions. The Supervisor may request one replacement in total by rejecting a reading with a reason and `retry: true`. Both selected readings must be accepted before a comparison can be submitted. The original readings are attached for human review. No file access or automatic retry is implied.

## Try a read-only review

1. Open a non-sensitive test project with a `README.md` and a `package.json`. Start a fresh session and select the **Slot Agents** preset before sending a message.
2. Select the explicit **read-only** permission preset. Avoid custom or automatic permissions when roles need to inherit a preset. No example modules are required.
3. Send this request to the Coordinator:

   > Have one teammate compare the installation instructions with the package name and version. Have another compare the documented Node.js requirements with the engines field. Ask for an independent review, then summarize each finding with its file location, evidence and open questions. Do not use the network, install dependencies or edit project files.

4. Open the **Slot Agents** tab to inspect tasks, team instances, calls and pending requests. Check the evidence before accepting or archiving the result. A successful call does not mean the result is correct.

Coordination, execution, review and retries can cost more than a single-agent session. Start small and monitor usage.

## How teams work

- A **module** defines the team. Each **instance** has its own context. A **call** is one reviewable request. Calls queue in order by default; a queued call can move to a separate team for parallel work.
- The Coordinator routes requests, the Supervisor plans and checks delivery, and the Reviewer independently checks the plan and results. Roles have separate sessions and tool permissions.
- The workspace library stores versioned modules, skills and documents separately from task history. Only a human can approve a specific asset draft for publication in the dashboard.

The bundled [examples](library/README.md) are optional and are not copied automatically. From the package directory, preview the changes below, then repeat with `--apply` if the destination and files are correct.

```sh
node scripts/seed-modules.mjs --destination-library /path/to/workspace/library
```

## Safety and compatibility

- **Separate contexts are not separate operating systems.** Child sessions inherit permissions by default. Agent positions can request a specific sandbox preset. Elevation requires explicit owner approval for the workspace, exact published module revision, compiled definition and position. Revoking an extra grant does not stop running processes. Package tools can run as the Host user, access files and networks, and inherit credentials from the environment. Review tool code before granting access.
- Keep `library/task-record/` out of Git. It can contain project data and tool output. Do not edit records or remove writer locks. Stop sessions and back up data before cleanup. Uninstalling is not a cleanup procedure; cancellation does not undo external effects.
- The declared DSH range is `^0.4.0-rc.2`, not a guarantee for every matching or later version. Version 0.8.x remains the DSH 0.3 line; 0.12.x uses the DSH 0.4 Session creation, Workspace and lifecycle contracts. Headless commands include `/module-load`, `/module-status` and `/module-off`. Legacy workflow, employee and roster sessions are not migrated in place. Keep their records and start a new session.
- **DSH session auto-resume is not directly compatible.** Slot Agents roles are ordinary top-level Sessions, so the experimental auto-resume bundle can mark and restore them outside Slot Agents' uncertain-result protection. The plugin refuses to load when `sessionAutoResume` is present unless the profile explicitly accepts the risk with `allowUnsafeSessionAutoResume: true`. Keep that bundle off.
- **The Team default does not apply to Slot Agents roles.** A new role explicitly writes `team/mode:false` in a prepended `agent/created` listener before the Team default logic; a native Coordinator root keeps its own Team choice.
- **Archive and permanent deletion release role work.** The plugin declares active work, cancels roles and releases its Agent handles when DSH asks the session owners to stop, and records the root as user-paused. Archiving or deleting a Coordinator does not automatically delete Slot Agents' independent role Sessions or signed task records; they are retained as audit data and a later restore must be resumed explicitly after checking for missing role Sessions.

For details, see the [usage guide](docs/slot-agents/guides/usage.md), [dashboard guide](docs/slot-agents/workbench.md) and [architecture](docs/slot-agents/core/ARCHITECTURE.md) in Chinese.
