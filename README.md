# Penpot Better MCP

**English** · [繁體中文](README.zh-TW.md)

Give your AI client a Penpot editor link to inspect pages, edit designs in batches or split work across agents. **You can close your own browser.** When an operation needs the editor, the gateway opens the right tab on a Linux server and releases it when idle.

[Set up on Linux](#first-run-on-linux) · [Batch editing examples](docs/agent-guide.md#batch-edits)

## How much time does it save?

With the file already open, the official plugin took **3.31 s** to rescan the names, positions and sizes of 3,000 rectangles. Better MCP read the same data directly in **23.49 ms**. Recoloring and saving 1,000 rectangles went from **2.12 s to 231.13 ms**.

![Speedup over the official plugin for five tasks. Direct reads were 141.0× as fast for a rescan of 3,000 rectangles and 258.0× as fast for one lookup. Recoloring 1,000 rectangles had a 9.2× speedup. Full timings follow.](docs/assets/speedup.svg)

| Task | Official plugin in Chromium | Direct via Better MCP | Speedup |
|---|---:|---:|---:|
| First scan of 3,000 rectangles | 9.13 s | 265.04 ms | **34.4×** |
| Rescan the same 3,000 rectangles | 3.31 s | 23.49 ms | **141.0×** |
| Look up one rectangle on that page (warm) | 1.06 s | 4.11 ms | **258.0×** |
| Create 100 rectangles from a cold start | 5.37 s | 46.19 ms | **116.2×** |
| Create 1,000 rectangles from a cold start | 17.53 s | 348.54 ms | **50.3×** |
| Rename and recolor 100 rectangles | 312.51 ms | 41.91 ms | **7.5×** |
| Recolor 1,000 rectangles | 2.12 s | 231.13 ms | **9.2×** |
| Rename one rectangle out of 1,000 | 432.63 ms | 154.31 ms | **2.8×** |
| Eight clients each rename a layer in one file (total) | 645.58 ms | 224.03 ms | **2.9×** |

We tested both routes through the same gateway on local Penpot and official MCP 2.20.0. Each route had one cold scan, three cold creations per size and 12 trials for each remaining task. Repeated trials show the median. Only the plugin starts Chromium on cold runs. Writes include save confirmation. [Method, slowest times and reproduction steps](docs/performance.md)

**Direct reads return saved data.** Each request revalidates access with Penpot and can reuse the index when the file is unchanged. A [separate comparison of Better MCP versions](docs/performance.md#repeated-reads-across-gateway-versions) measured direct reads on both versions. Median time to rescan 3,000 rectangles fell from 51.08 ms to 13.16 ms (3.88×).

### Boards and layers in hybrid mode

The write timings above cover independent root rectangles. The table below compares the previous gateway (`44f6520`) running the same tasks via the official plugin with the new direct routes. Values are median milliseconds per batch. Cold trials include opening the file.

| Task | Trials per route | Previous Browser | Browserless |
|---|---:|---:|---:|
| Recolor 100 layers on a fixed board | 12 | 3,657.73 | **49.97** |
| Retrieve one original PNG fill, warm | 20 | 422.22 | **8.37** |
| Create a fixed board and 100 rectangles, cold | 3 | 5,309.64 | **55.12** |
| Append 10 rectangles to an existing fixed board | 12 | 276.00 | **48.73** |
| Create a row, a column and 32 rectangles, cold | 3 | 7,467.62 | **33.15** |

Browser mode also gained faster lookups. A separate run recoloring 100 layers took 254.20 ms in the updated Browser mode and 49.31 ms directly. Existing Flex reflow, text content, component propagation and rendering still use the plugin. Choose Browser for live collaboration. [Full timings and correctness checks](docs/performance.md#hybrid-routing-and-correctness)

## First run on Linux

Use a Linux host with Docker Engine, the Compose plugin, Bash and flock. Sign in with a Penpot account that supports password login. Run this in the extracted Linux bundle or this checkout. The host needs no Node.js, browser or desktop environment.

```bash
./setup
```

1. Paste an editor link. Check the displayed domain before entering your email and password. If you have no link, enter a site URL or press Enter for Penpot Cloud and choose a team, project and file.
2. Check the file and page names from the trial read. If you use the Linux Codex CLI, approve the proposed connection. Other trusted local clients can use the absolute path to `setup` as the stdio command with arguments `["connect"]`.
3. Reload the client and ask it to list the file name and pages from the same link without changing anything. Run `./setup status` to check the client's first successful read. The installer's own probes are excluded.

**New connections start read-only.** To enable editing, run `./setup enable-edit` and review the site, account, client and optional file preview. Only authorize trusted clients. The official `penpotMgmt` API can change or delete other files, projects and teams accessible to the account. A document link selects a target without limiting those permissions.

See the [Linux guide](docs/linux.md) for SSH, other clients, upgrades, rollback, login renewal and removal. For an existing manual installation, read the migration notes before using `./setup adopt` to retain its credential and access.

| Task | Command |
|---|---|
| Find a file without a URL | `./setup browse` |
| Check the service or test a file | `./setup status` or `./setup test` |
| Give another agent a separate credential | `./setup add review`, then `./setup codex review` or `./setup export review` |
| Pause editing or revoke a credential | `./setup read-only review` or `./setup revoke review` |
| Renew an expired login | `./setup login` |
| Review an uncertain save or rollback | Check the saved design with `read_document` and have the operator run `./setup recover`. Never replay the script automatically |

## Tools

| Tool | Purpose |
|---|---|
| `list_documents` | Browse teams, projects and files or search across a team with full paths |
| `read_document` | Read saved summaries, shapes, statistics, design tokens, pages and object subtrees |
| `gateway_status` | Check login, reads, official MCP, browser count, queue and optional file access. Read-only clients have these first three tools |
| `apply_changes` | Preview or apply a batch by URL. Create boards, rectangles, text and component instances or update layers |
| `open_document`, `inspect_document`, `open_page` | Open a managed editor, inspect capabilities and select a page |
| `high_level_overview`, `penpot_api_info` | Look up official Plugin API usage |
| `execute_code`, `queued_edit` | Run trusted Plugin JavaScript or inspect and cancel waiting work |
| `export_shape` | Fetch a saved PNG fill by URL, or use a live handle for rendered PNG, SVG and fill export |
| `flush_document`, `close_document` | Confirm saving and release unused handles |

[Official Penpot MCP](https://help.penpot.app/mcp/) handles session dispatch, the Plugin API, file management, native saving and rollback notices. This gateway handles URL routing, browser lifecycle, scheduling and recovery. Saved reads use Penpot's backend even if the official sidecar is offline.

**For agent-only editing**, paste the link and ask “Preview changing these 100 rectangles to blue.” The [batch tool](docs/agent-guide.md#batch-edits) validates the whole request. Eligible layer properties, fixed boards and new simple Flex boards can go directly to Penpot. Text content, existing layout changes and component updates use the official plugin. You can close your own browser.

**For real-time collaboration**, tell your agent “Use Browser mode on this shared file” or set `PENPOT_WRITE_MODE=browser` for the installation. The default `auto` mode assumes all writers use one gateway. Other people or services could have their changes overwritten.

## Sharing with agents

- Use one site and one Penpot login per installation. Separate credentials isolate document handles and Plugin storage. All `./setup connect` and HTTP clients use the same scheduler.
- All pages in one file share a queue. Pass `expectedSnapshotId` when editing from saved data. A stale version returns `WRITE_CONFLICT` before the script runs. Human editors, other gateways and unsaved changes can still intervene.
- Different files run concurrently. By default, two browsers can stay resident and idle browsers close after ten minutes. Try `PENPOT_MAX_WORKERS=1` on small hosts. Allow memory headroom for large files.
- Workspace links support a configured site subpath. Copy links from the editor. Viewer and share links, cross-site routing, tenant isolation and automatic SSO or MFA login are unsupported.

<details>
<summary>Manual deployments and advanced settings</summary>

Manual mode retains a single bearer token with full editing access. Keep this workflow separate from guided setup. Use Node.js 22+ on the host. Only copy [.env.example](.env.example) to `.env` when starting fresh. Set `PENPOT_BASE_URL`, `LOCAL_UID` and `LOCAL_GID`. When upgrading, preserve existing settings and check the site and plugin versions. Finish pending work, then run `npm run init` to create the recovery directory. It preserves existing tokens.

```bash
npm run init
docker compose build gateway
docker compose run --rm auth --enable-mcp
docker compose up -d upstream gateway
```

For Streamable HTTP, use `GATEWAY_HTTP_URL` and keep `Authorization: Bearer <token>` in private client settings using the value of `.state/gateway-token`. Protect `.env` and all of `.state`, including `recovery`. In manual mode use `docker compose exec gateway node dist/operator.js recover` for recovery. Stop the gateway before renewing the session. Use `docker compose down` to stop manual services once work is done.

For a single manual stdio process, stop the HTTP gateway, run `docker compose up -d upstream`, then `docker compose run --rm --no-deps -T gateway --stdio`. Separate processes cannot share queues. Compose locks the state directory to one gateway.

The default official image is pinned to 2.20.0. For 2.18.6 sites set `PENPOT_MCP_IMAGE` as shown in the example and keep `PENPOT_MCP_ROUTING=explicit`. Manual mode defaults to explicit session selection. Only use `paired` with a private official service verified to isolate connections by token. Upgrading this gateway leaves the Penpot site and database untouched.

Match `GATEWAY_PORT` (default 4545) to the client URL. `PENPOT_IDLE_MS` defaults to 600000. `PENPOT_MAX_WORKERS` allows 1 through 16. `PENPOT_DIAGNOSTICS=false` disables routine logs. Shortening `GATEWAY_STOP_GRACE_PERIOD` from five minutes can interrupt saving. Reopen handles after a restart.

Native Node deployments need dependencies, a browser, upstream addresses and a session path. Log in with `node --env-file=.env --import tsx src/auth-cli.ts --enable-mcp` and run `node --env-file=.env dist/main.js --http` after building. Set a private `GATEWAY_CONTROL_SOCKET` path for operator recovery and run `node --env-file=.env dist/operator.js recover` with the same environment.

</details>

## Development

```bash
npm ci
npm run check && npm test && npm run build
npm run package:linux
```

The bundle and SHA-256 checksum are written to `test-results/`. See [testing](docs/testing.md), [architecture and diagnostics](docs/architecture.md), [agent guide](docs/agent-guide.md), [browserless reads](docs/browserless-reads.md), [performance](docs/performance.md) and the [original proposal in Traditional Chinese](docs/proposal.zh-TW.md).

[MIT License](LICENSE). Penpot and other dependencies retain their own licenses.
