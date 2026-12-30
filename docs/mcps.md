# MCP Servers

Built-in Model Context Protocol (MCP) servers ship with oh-my-opencode-slim and give agents access to external tools - library documentation and code search.

---

## Built-in websearch (recommended)

The plugin no longer ships a websearch MCP. OpenCode has a built-in `websearch` tool that replaces it, so you do not need an extra MCP server.

OpenCode searches with one of its built-in providers: Exa, Firecrawl, Parallel, Tavily or TinyFish. Connect a provider from the TUI with `/connect`, or set its API key environment variable before starting OpenCode (for example `TAVILY_API_KEY`). To skip the provider selection prompt, set the provider in `opencode.json[c]`:

```jsonc
{
  "websearch": {
    "provider": "tavily",
  },
}
```

Use `"random"` to pick an available provider automatically, or set `"websearch": false` to remove the tool. Control access per agent with a native `websearch` rule in `agents.<id>.permissions`, for example `{ "action": "websearch", "resource": "*", "effect": "allow" }` (all tools are allowed by default).

---

## Built-in MCPs

| MCP        | Purpose                                     | Endpoint                       |
| ---------- | ------------------------------------------- | ------------------------------ |
| `context7` | Official library documentation (up-to-date) | `https://mcp.context7.com/mcp` |
| `gh_grep`  | GitHub code search via grep.app             | `https://mcp.grep.app`         |

### User-defined entries win

If a host MCP entry uses the same name, Slim does not replace it or fill in
its fields. Fork `disabled_mcps` suppresses Slim's built-in registration and
selection of those names. Use native configuration or `mcp.use` to disable a
host-defined entry or to deny access across the final inventory.

---

## Default Permissions Per Agent

Slim registers these MCP servers globally and applies role defaults as native
permission rules at registration. Native `agents.<id>.permissions` rules can
narrow or open those defaults.

| Agent          | Default MCPs             |
| -------------- | ------------------------ |
| `orchestrator` | all except `context7`    |
| `explorer`     | `context7`, `gh_grep`    |
| `designer`     | none                     |
| `oracle`       | none                     |
| `fixer`        | none                     |
| `observer`     | none (`disabled_agents`) |
| `council`      | none                     |
| `councillor`   | none                     |

---

## Configuring MCP Access

MCP access compiles to native OpenCode `<mcp>_*` permission actions (for
example `context7_*` or `gh_grep_*`). You can configure it per agent either
concisely in `oh-my-opencode-slim.json[c]` or directly in `opencode.json[c]`:

### Per-agent `mcps` selector in Slim (supports wildcards and exclusions)

Use `mcps` under root `agents.<id>` or a preset to grant all enabled MCP
servers with exclusions — including servers added later — without opening
non-MCP tools:

```jsonc
{
  "agents": {
    "fixer": { "mcps": ["*", "!render"] }
  }
}
```

### Native `agents.<id>.permissions` rules in `opencode.json[c]`

```jsonc
{
  "agents": {
    "oracle": {
      "permissions": [
        { "action": "context7_*", "resource": "*", "effect": "allow" },
        { "action": "gh_grep_*", "resource": "*", "effect": "deny" }
      ]
    }
  }
}
```

**Rules and precedence:**

- Slim compiles `mcps` (or the role defaults above) into `<mcp>_*` entries at
  registration time. OpenCode then appends native global `permissions` and
  `agents.<id>.permissions`; the last matching rule wins.
- Native rules can change registration defaults. They cannot bypass the
  [managed-child veto](configuration.md#agent-permissions) on a specific
  denial or restore a server denied by `mcp.use`.
- Only registered, enabled MCP servers can be opened.
- Only registered, enabled MCP servers can be opened.
- A `<mcp>_*` action covers that server's tools. OpenCode's MCP resource and
  event tools use separate native actions (`opencode_list_mcp_resources`,
  `opencode_read_mcp_resource`, `opencode_list_mcp_events`) and are controlled
  by their own agent rules.
- For installed packages, explicit owner `mcps` entries in
  `oh-my-opencode-slim.json[c]` can grant extra MCP servers beyond the package
  manifest without expanding core tools; see
  [Marketplace customization](marketplace.md#customize-an-installed-agent) and
  [ADR-006](adr/006-per-agent-skill-and-mcp-selectors.md).

A global `mcp.use` policy removes a server from the final registry for every
agent and child session; an agent grant cannot restore it. Agent restrictions,
consent gates, and narrower tool or resource restrictions still apply.

---

## Denying MCPs Globally

To deny an MCP server for every agent, add an OpenCode `mcp.use` policy to
`opencode.json[c]`:

```jsonc
{
  "policies": [
    { "action": "mcp.use", "resource": "gh_grep", "effect": "deny" },
  ],
}
```

OpenCode applies this policy to the final registry, including Marketplace
agents and host-defined servers. Fork `disabled_mcps` is not a substitute for
that policy. Marketplace Skill/MCP capabilities default to the manifest;
explicit owner selectors can expand them without expanding core tools.
