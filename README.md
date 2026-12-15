# pi-ahp

[![CI](https://github.com/Qusic/pi-ahp/actions/workflows/ci.yml/badge.svg?branch=main&event=push)](https://github.com/Qusic/pi-ahp/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/pi-ahp)](https://www.npmjs.com/package/pi-ahp)
[![pi](https://img.shields.io/npm/dependency-version/pi-ahp/@earendil-works/pi-coding-agent?label=pi)](https://github.com/earendil-works/pi)
[![AHP](https://img.shields.io/npm/dependency-version/pi-ahp/@microsoft/agent-host-protocol?label=AHP)](https://github.com/microsoft/agent-host-protocol)
[![License](https://img.shields.io/npm/l/pi-ahp)](LICENSE)

`pi-ahp` is an [Agent Host Protocol](https://github.com/microsoft/agent-host-protocol) host for the [pi coding agent](https://github.com/earendil-works/pi).

It embeds pi and makes its sessions available to AHP clients over WebSocket. Interoperability is primarily tested with [Agent Host support in Visual Studio Code](https://code.visualstudio.com/docs/agents/concepts/agent-host) and [Agent Console for iPhone and iPad](https://qusic.github.io/agent-console/), but the host is not limited to either client.

The project is under active development; expect rough edges and occasional instability. Contributions are welcome.

## Requirements

- Node.js 24 or later
- At least one model provider configured for pi

## Usage

```sh
npm install --global pi-ahp
```

`pi-ahp` starts a direct WebSocket listener and prints its connection URL:

```sh
pi-ahp
```

On first run, it creates `~/.pi/ahp/settings.json` with a free port and a random token, for example:

```json
{
	"host": "127.0.0.1",
	"port": 32145,
	"token": "<generated token>"
}
```

`PI_AHP_DIR` overrides the pi-ahp data directory and must be absolute.

The token is optional and may be set to `null`. Without a token, WebSocket requests with an `Origin` header are rejected; this is not local authentication.

The host and port can also be overridden for one run:

```sh
pi-ahp --host 127.0.0.1 --port 31546
```

Enter the printed URL in any AHP client. When the output is not a terminal, as when a service writes it to a log file, the URL leaves the token out; copy it from `settings.json`. The direct listener is bring-your-own-network: reach it through Tailscale, SSH port forwarding, a reverse proxy, or any other network you manage. Keep the connection token enabled whenever the listener is reachable beyond localhost.

When `pi-ahp` runs under a service manager that starts it again after it exits, such as launchd's `KeepAlive` or systemd's `Restart=always`, restart it with:

```sh
pi-ahp restart
```

The new host sends each session that had a turn running a system notification as a new turn, so the agent picks up where it was cut off. Stopping the host any other way, with a signal, Ctrl+C or a crash, resumes nothing.

`pi-ahp-tunnel` instead creates or reuses a Microsoft Dev Tunnel for clients that support it, including VS Code and Agent Console. It requires the [`devtunnel` CLI](https://aka.ms/devtunnels/download) and does not use the direct-listener settings:

```sh
devtunnel user login
pi-ahp-tunnel
```

Run either command with `--help` for all available options.

### Visual Studio Code

VS Code exposes remote Agent Host setup only in its dedicated Agents window, not in a regular editor window. From a regular window, run **Chat: Open Agents Window**.

If the remote-host commands are unavailable, or if you want to use a direct connection without signing in to GitHub, add these settings to VS Code's user `settings.json` before opening the Agents window:

```json
{
	"chat.remoteAgentHostsEnabled": true,
	"chat.agentHost.allowSignedOutWhenUsable": true
}
```

The signed-out option is currently experimental and desktop-only. When prompted, choose **Continue Without Signing In**; you do not need to preconfigure a host manually.

- **Direct WebSocket:** run **Agents: Add Remote Agent Host...** and paste the URL printed by `pi-ahp`.
- **Dev Tunnel:** sign in to the same account in VS Code, then run **Agents: Connect to Remote Agent Host via Dev Tunnel**. Tunnel discovery requires sign-in.

If VS Code on one computer is your only client, the third-party [Pi VS Code Agent](https://marketplace.visualstudio.com/items?itemName=eliasbenb.pi-vscode-agent) extension can set up and manage `pi-ahp` for you and connect it to VS Code's Chat. To share one host with other clients, set it up by hand as above, so you control where and how it runs.

### iPhone and iPad

I also make [Agent Console](https://qusic.github.io/agent-console/), a paid native AHP client for iPhone and iPad. Purchasing it helps support continued work on both Agent Console and `pi-ahp`.

Agent Console connects with the direct URL printed by `pi-ahp`, or through a tunnel created by `pi-ahp-tunnel` when signed in to the same Dev Tunnels account. pi and its model credentials remain on the host; Agent Console has no hosted chat backend. See the [Agent Console setup guide for Pi Coding Agent](https://qusic.github.io/agent-console/docs/pi-coding-agent/) for details.

With notification permission and per-host consent, Agent Console can notify you when a response is ready or fails via [pi-ahp webhooks](#webhooks).

## AHP support

Implements AHP **1.1** and accepts clients that offer protocol version 1.x or 0.9.x.

The following is a high-level mapping to the [official AHP specification](https://microsoft.github.io/agent-host-protocol/specification/overview).

🟢 Supported · 🟡 Planned · 🔴 Out of scope

| Feature                                  | Status | Notes                                                                               |
| ---------------------------------------- | :----: | ----------------------------------------------------------------------------------- |
| Connection lifecycle and reconnect       |   🟢   | Active work survives a temporary connection loss, but not a host restart            |
| Durable sessions and history             |   🟢   | Completed history for the active conversation branch recovers after restart         |
| Streaming chat and tool calls            |   🟢   | One chat per session                                                                |
| Steering, queues, drafts, and truncation |   🟢   | Drafts and unconsumed queues do not survive a host restart                          |
| Models, session setup, and completions   |   🟢   | Model and thinking-level selection, working directory, and `@` file completions     |
| Text attachments                         |   🟢   | Client-provided text, local file references, and embedded UTF-8 text                |
| Files and watches                        |   🟢   | Host-local `file:` resources only                                                   |
| Interactive terminals                    |   🟢   | Client-owned; terminals and scrollback end when the host stops                      |
| Images and vision                        |   🟢   | Embedded image attachments for vision-capable pi models                             |
| Changeset views                          |   🟢   | Latest commit and uncommitted changes in Git workspaces                             |
| Persistent session read/archive controls |   🟢   | Host-owned metadata outside pi session files                                        |
| Customizations                           |   🟢   | pi's skills and prompt templates, read-only, with `/` completions                   |
| Tool catalogue and client tools          |   🟡   | Show available pi tools and let connected clients contribute tools                  |
| Terminal command detection               |   🟡   | Group terminal output by command and exit status                                    |
| Multiple chats or working directories    |   🔴   | A pi session has one active branch and cwd; branches are not simultaneous AHP chats |
| Custom agents                            |   🔴   | pi sub-agents are extension tools rather than selectable agents                     |
| Elicitation                              |   🔴   | pi's extension dialogs are its own app UI, not requests within a turn               |
| Tool input and result confirmation       |   🔴   | pi has no built-in permission policy                                                |
| Errored-turn resume                      |   🔴   | pi cannot reopen a finalized turn                                                   |
| MCP lifecycle and Apps                   |   🔴   | pi's MCP support does not expose enough to hosts                                    |
| Annotations                              |   🔴   | There is no corresponding pi session state                                          |
| Automations and automation runs          |   🔴   | pi has no scheduler or automation-run model                                         |
| AHP protected-resource authentication    |   🔴   | pi manages model-provider credentials itself                                        |
| OTLP telemetry channels                  |   🔴   | pi does not provide host telemetry as OTLP                                          |

### Webhooks

The non-standard root request `x-qusic/ahp-webhook/set` is advertised by `initialize.result._meta["me.qusic.ahp-webhook"] = 1`. It persists one client-provided URL and JSON body per AHP `clientId`; send `webhook: null` to clear it. [Agent Console](#iphone-and-ipad) uses this extension for push notifications. Example `params`:

```json
{
	"channel": "ahp-root://",
	"webhook": {
		"url": "https://example.com/webhook",
		"body": {
			"session": "$session",
			"event": "$event",
			"workspace": "$workspace",
			"detail": "$detail"
		}
	}
}
```

On turn completion (`ready`) or error (`error`), the host POSTs the body to that URL, replacing only whole JSON values `$session` (full URI), `$event`, `$workspace` (working-directory name), and `$detail` (user-message excerpt). The body may be any JSON value. Registrations survive disconnects but expire 24 hours after the last successful `set`; another `set` renews the lease. Delivery is best-effort without retries. HTTPS is required except for HTTP to the Host's `localhost`, `127.0.0.1`, or `[::1]`.

## License

[MIT](LICENSE)
