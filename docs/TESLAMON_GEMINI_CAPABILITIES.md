# TeslaMon Gemini Live capabilities

TeslaMon keeps one parked Gemini Live conversation on screen. The server and
browser negotiate capabilities for the signed-in owner. Private tools and
Google Search grounding are mutually exclusive in an upstream session. When
personal tools are enabled, the browser does not attach Google Search. An
explicit video request can use the separate existing same-tab media lookup:
the browser shows the exact query and requires a trusted confirmation before
an external lookup in a personal-tools session. That lookup does not receive
chat history, tool result data, assistant text, or the vault. General Google
Search grounding is available only without personal tools.

The Live model selector supports 3.8 and 4. Gemini 4 can opt into background
thinking; the default is fast. Intermediate status updates are not final
turns and never authorize actions. The microphone still requires the existing
parked entry flow; off, hidden, or disconnected sessions cannot initiate work.

## Mac rollout

These are server settings. Keep them local to the authorized Mac deployment and
do not put values for an owner, vault, or secret in GitHub or browser assets.
The Gemini key remains in the existing owner-only Mac credential file.

- Set the exact signed owner subject and issuer with
  `TESLAMON_GEMINI_LIVE_OWNER_SUBJECT` and `TESLAMON_GEMINI_LIVE_OWNER_ISSUER`.
  Do not guess them or use a login email in place of the signed subject.
- Same-tab playback and fullscreen have separate default-off gates:
  `TESLAMON_GEMINI_LIVE_PLAYBACK_ENABLED` and
  `TESLAMON_GEMINI_LIVE_FULLSCREEN_ENABLED`. A browser gesture may still be
  needed for native fullscreen.
- `TESLAMON_GEMINI_LIVE_TOOLS_ENABLED` enables only separately configured
  owner tools. `TESLAMON_GEMINI_LIVE_HA_LIGHT_WRITE_ENABLED` and
  `TESLAMON_GEMINI_LIVE_HA_LIGHT_WRITE_LABELS_JSON` govern explicit
  individual light writes. No general Home Assistant service, locks, garage,
  scenes, or areas are authorized. A finalized matching owner request and a
  current, trusted confirmation are both required. Optional light/climate
  reads are separately configured.
- `TESLAMON_GEMINI_LIVE_TESLA_READ_ENABLED` allows only the local charging
  status adapter. No commands or wake operation are exposed.
- `TESLAMON_GEMINI_LIVE_OBSIDIAN_READ_ENABLED` requires a curated read-only
  export, not an active vault. Set
  `TESLAMON_GEMINI_LIVE_OBSIDIAN_VAULT_ROOT` to that export and
  `TESLAMON_GEMINI_LIVE_OBSIDIAN_ALLOWED_PATHS_JSON` to specific relative
  paths. The export must contain a regular root marker named
  `.teslamon-obsidian-export.json` with schema `teslamon-obsidian-export.v1`,
  `readOnlyExport: true`, and matching `allowedPaths`. Do not export
  sensitive material. Approved note excerpts are sent to Gemini for explicit
  lookups; they are not sent to public search.

No new feature permission is implied by installing the release. Enable a tool
only after validating its concrete local configuration and authorized scope.
The automated suites use fixture notes, mock service adapters, mock Google
frames, and no live microphone.
