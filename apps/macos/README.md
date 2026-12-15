# Rally for macOS (Swift)

Native SwiftUI/AppKit frontend (macOS 14+) talking to the existing Node
runtime as a local sidecar. The Electron app remains the Windows client and
the macOS fallback until the Swift app reaches parity.

## Architecture

- `Sources/RallyMac/SidecarManager.swift` owns the sidecar process: per-launch
  token, stdout handshake, crash restart with backoff, graceful shutdown via
  stdin close.
- `Sources/RallyMac/RallyClient.swift` speaks the same RPC/event HTTP shapes
  as the cloud runtime (`POST /v1/rpc`, `POST /v1/events`), so cloud mode
  reuses the same client.
- The sidecar entry is `src/main/sidecar.ts`: loopback-only HTTP, Bearer
  token auth, vault key received over stdin (held by the shell in the
  Keychain), business handlers shared with Electron IPC and the cloud runtime.

## Develop

```bash
# Terminal 1: nothing to start by hand; the shell spawns the sidecar.
cd apps/macos
RALLY_SIDECAR_NODE="$(which node)" \
RALLY_SIDECAR_ENTRY="$PWD/../../src/main/sidecar.ts" \
swift run
```

The sidecar needs the repo dependencies installed (`npm install
--ignore-scripts` at the repo root, plus `npm run build` for workspace
packages) when running from source.

## Build the app bundle

```bash
apps/macos/scripts/build-app.sh            # ad-hoc signed Rally.app
RALLY_SMOKE=1 apps/macos/dist/Rally.app/Contents/MacOS/RallyMac
```

Set `RALLY_SIDECAR_BUNDLE` to a directory containing `node` and `server/`
(the `out/server` bundle plus a Node binary) to embed the runtime, and
`RALLY_SIGN_IDENTITY` for Developer ID signing.

## Milestones

M0: sidecar + shell skeleton, menu bar, smoke mode.
M1.5 (this): main interface replicating the original renderer (MD3 preset
themes, dual panels, chat, workstation; mascot static placeholder).
M2 usable loop, M3 settings/connectors,
M4 terminal/browser, M5 switch-over. See the planning doc in the goal
workspace.

CI builds the sidecar bundle with `npm run build:server`, which hydrates model data first so a fresh checkout works.
