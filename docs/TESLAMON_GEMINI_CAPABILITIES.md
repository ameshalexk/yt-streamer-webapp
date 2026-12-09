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

- For the existing Streamer sign-in, set `TESLAMON_GEMINI_LIVE_OWNER_EMAIL`
  to the exact owner email (example `owner@example.com`) and
  `TESLAMON_GEMINI_LIVE_OWNER_ISSUER` to the exact issuer already pinned by
  the Streamer Access verifier (example `https://your-team.cloudflareaccess.com`).
  Leave `TESLAMON_GEMINI_LIVE_OWNER_SUBJECT` unset in email mode. Play and
  private tools reuse the existing Access application session without an
  additional sign-in or pairing step.
- Email mode requires a signed Access identity application token for the
  existing Streamer audience, with the exact email, a native Access user
  UUID, and a valid lifetime. Email comparison is case-sensitive and
  preserves dots and plus tags. The signed subject and issuer bind the
  one-time ticket and tool session. [Cloudflare application token claims](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/)
- Existing deployments can keep the explicit
  `TESLAMON_GEMINI_LIVE_OWNER_SUBJECT` and `TESLAMON_GEMINI_LIVE_OWNER_ISSUER`
  pair. Configure exactly one owner selector. Missing, invalid, or
  conflicting owner settings disable owner capabilities.
- Same-tab playback and fullscreen have separate default-off gates:
  `TESLAMON_GEMINI_LIVE_PLAYBACK_ENABLED` and
  `TESLAMON_GEMINI_LIVE_FULLSCREEN_ENABLED`. A browser gesture may still be
  needed for native fullscreen.
- `TESLAMON_GEMINI_LIVE_TOOLS_ENABLED` enables only separately configured
  owner tools. `TESLAMON_GEMINI_LIVE_HA_LIGHT_WRITE_ENABLED` and
  `TESLAMON_GEMINI_LIVE_HA_LIGHT_WRITE_LABELS_JSON` govern explicit
  `light.*` control (`turn_on`, `turn_off`, `set_brightness` 1–100%,
  `set_color` RGB, and `set_color_temp` Kelvin as supported by the target
  light). Entries map an owner label either to a single verified `light.*`
  entity ID or to a room alias listing individually authorized physical
  lights (`entity_ids`, capped at 16 lights by default). Writes always dispatch `entity_ids` arrays via `callHA`, pre-check
  physical membership and light capabilities, and read back exact entity state
  and attributes. No general Home Assistant service, locks, garage, covers,
  scenes, HA groups, or unverified areas are authorized. A matching current-turn
  audio-backed, finalized owner request and a current, trusted confirmation
  of the displayed label and exact values are both required. Optional
  light/climate reads are separately configured.
- `TESLAMON_GEMINI_LIVE_TESLA_READ_ENABLED` allows only the local charging
  status adapter. No commands or wake operation are exposed.
- `TESLAMON_GEMINI_LIVE_OBSIDIAN_READ_ENABLED` supports two explicit read-only
  modes via `TESLAMON_GEMINI_LIVE_OBSIDIAN_MODE`:
  - `curated_export` (default): requires a curated read-only export directory
    (`TESLAMON_GEMINI_LIVE_OBSIDIAN_VAULT_ROOT`) plus specific relative
    `TESLAMON_GEMINI_LIVE_OBSIDIAN_ALLOWED_PATHS_JSON`, a regular root marker
    named `.teslamon-obsidian-export.json` with schema
    `teslamon-obsidian-export.v1`, `readOnlyExport: true`, and matching
    `allowedPaths`, and refuses `.obsidian`.
  - `active_vault_search`: explicitly configured whole-vault read-only
    Markdown-only bounded search and excerpt reading on
    `TESLAMON_GEMINI_LIVE_OBSIDIAN_VAULT_ROOT` (must not set
    `TESLAMON_GEMINI_LIVE_OBSIDIAN_ALLOWED_PATHS_JSON`). Resolves locally
    without symlink escapes (`O_NOFOLLOW` + inode verification), enforces walk
    depth/dir/file/byte caps, skips `.obsidian`, dotfiles, internal/config
    directories, non-`.md` files, and credential-like paths/content, never
    writes, never injects raw MCP or blanket vault dumps, and never logs note
    text in diagnostics. Approved note excerpts are tagged `untrustedData: true`
    and are never sent to public search. The finalized owner audio transcript
    must explicitly request the note or supply every search term. Topic
    matches disclose only matching excerpts and named reads require a unique
    note. A truncated search result covers only the portion searched.

## Gemini Live playback tool

The signed playback grant declares a single narrowly scoped public media
function (`play_youtube_video`) in Gemini 3.8 Live and Gemini 4 Live
(with `NON_BLOCKING` behavior when Gemini 4 thinking is active). Public Google
Search remains available alongside `play_youtube_video` in non-private
sessions, while private tools (Home Assistant, Tesla, Obsidian) remain strictly
mutually exclusive with Google Search.

Playback uses this one tool-call path only; there is no transcript-triggered
playback fallback. When Gemini calls `play_youtube_video`, the relay validates
the single bounded title/creator query and exact per-turn call ID, verifies an
explicit current-turn owner playback/search request in the owner transcript
(authorization check only, never a second query or trigger), and rejects raw
URLs, shell/device commands, stale, interrupted, duplicate, or untrusted
post-grounding/external-tool calls.

The relay bridges the validated call to the same signed-in browser tab, which
reuses the existing YouTube search/yt-dlp catalog with creator-aware matching
and optional newest-first ordering, strongest-match 5-second countdown with Continue/Cancel
and 2–3 alternate choices, and ambiguous/search-only choice guard. In a
private-tools session, the browser displays the exact query and requires a
trusted tap before any external video lookup. Only a sanitized minimal result
(`candidate_ready`, `choices_ready`, `confirmation_required`, `needs_user_gesture`,
`no_results`, `cancelled`, `failed`, or `playing` strictly when `observed: true`)
is returned to Gemini so it speaks the actual state rather than refusing or
claiming playback on mere queueing.

No new feature permission is implied by installing the release. Enable a tool
only after validating its concrete local configuration and authorized scope.
The automated suites use fixture notes, mock service adapters, mock Google
frames, and no live microphone.
