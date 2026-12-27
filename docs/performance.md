# Performance

**English** · [繁體中文](performance.zh-TW.md) · [README](../README.md)

The README chart and table compare two routes through Better MCP `b0a66c3` on a local Docker installation of Penpot and official MCP 2.20.0. The browser route uses the official Plugin API in managed Chromium. The direct route reads saved data or submits supported changes to Penpot. Both start signed in with services running. Timings exclude AI inference. We divide plugin time by direct time before rounding for display.

## Saved reads and live editor scans

On an isolated Penpot 2.20.0 instance, `npm run test:reads` compared 3,000 rectangles with matching IDs, names, coordinates and dimensions, in batches of 1,000. Cold scans ran once per path inside a running gateway. Only the Plugin path launches an editor. Warm scans alternated for 12 samples each. With that sample count the 95th percentile equals the slowest sample.

|  | Cold · ms | p50 · ms | p95 / max · ms |
|---|---:|---:|---:|
| `read_document` | 258.04 | 27.52 | 42.34 |
| Plugin | 9,396.04 | 3,599.28 | 3,778.91 |

Looking up one rectangle on the same page took **4.59 ms** via `read_document` and **1,166.61 ms** via the Plugin at p50. The slowest of 12 warm lookups took 6.70 and 1,264.59 ms respectively. Both paths returned the same six fields. The [read benchmark](../test/browserless.ts) times all calls for a scan, including the result check. The explicit save flush between read trials falls outside the timer.

A deferred change followed by a saved read took 1,435.75 ms in one trial. The 2.20 Plugin includes a native save wait. Node RSS after the cold saved scan was 263.3 MiB, including test and serialization work. Chromium used no processes on that path. Browser processes after the cold Plugin scan summed to 1,952 MiB RSS. Summed RSS can count shared pages more than once. Results describe this workload and host load only.

## Repeated reads across gateway versions

This comparison measures **direct reads on two versions of Better MCP**. Two local HTTP MCP gateways read the same saved file on Penpot 2.20.0, alternating which went first. Both revalidated each batch with Penpot. Scans used batches of 1,000. We checked the results after timing each pair. The files and timing boundaries differ from the plugin comparison above.

| Warm read | Trials per version | `9521ca1` p50 / p95 / max (ms) | `b0a66c3` p50 / p95 / max (ms) | Speedup |
|---|---:|---:|---:|---:|
| Scan 3,000 rectangles | 80 | 51.08 / 55.53 / 60.46 | 13.16 / 17.39 / 22.71 | 3.88× |
| 8 simultaneous lookups among 3,000 | 80 | 100.73 / 110.06 / 125.09 | 17.87 / 22.22 / 25.27 | 5.64× |
| Look up one of 12,000 | 80 | 46.15 / 56.85 / 78.73 | 4.38 / 5.14 / 5.62 | 10.54× |
| Look up one of 24,000 | 90 | 102.56 / 136.54 / 149.87 | 102.19 / 139.70 / 149.88 | 1.00× |
| Summarize a file of 24,000 | 90 | 102.37 / 134.80 / 157.46 | 4.55 / 5.35 / 5.67 | 22.50× |

After a 304, the [read index](browserless-reads.md) avoids repeated decoding and sorting when the file fits. The 24,000-rectangle file exceeded the shared 16 MiB input budget, so only its summary benefited. In three runs with synthetic files totaling 14.8 MiB, the index in `160be39` increased median retained Node heap after garbage collection by 24.92 MiB over `9521ca1`. The index code was unchanged in `b0a66c3`.

## Batch edits over HTTP MCP

The [write benchmark](../test/write/mcp.ts) compares `apply_changes` in its default mode with a hand-written `execute_code` script using the official plugin. Both use the same gateway with on-disk recovery and equivalent files of independent root rectangles. The clock runs from the client call through confirmed save. This includes the direct tool's built-in preflight and readback. After timing each pair, the test independently checks the saved results on both files. No preview, fixture creation or independent check is timed.

| Workload | Trials per route | Plugin p50 / max (ms) | Direct p50 / max (ms) | Speedup |
|---|---:|---:|---:|---:|
| Create 100, cold | 3 | 5,129.64 / 5,503.06 | 51.39 / 66.79 | 99.82× |
| Create 1,000, cold | 3 | 17,515.09 / 17,629.55 | 298.72 / 308.95 | 58.63× |
| Rename and recolor all 100 | 12 | 309.79 / 364.99 | 43.72 / 51.09 | 7.09× |
| Recolor all 1,000 | 12 | 2,155.13 / 2,467.90 | 227.23 / 268.74 | 9.48× |
| Rename one of 1,000 | 12 | 419.42 / 448.45 | 149.37 / 156.60 | 2.81× |
| Eight clients, eight renames in a file of 100 | 12 | 641.84 / 676.18 | 232.96 / 245.18 | 2.76× |

- Cold trials use fresh files. The plugin opens a new Chromium editor and creates the entire batch in one script. Warm trials reuse the last file pair and keep the editor open. The benchmark alternates which route goes first.
- Each batch uses one call per route. Changing both name and fill on 100 rectangles uses 200 operations. Changing 1,000 fills reaches the 1,000-operation limit. Even one rename requires the direct tool to load and verify the file, which reduces the gain on sparse edits.
- The eight-client row measures elapsed time until all eight separate calls finish. They share a credential and edit distinct layers in one file through its queue. This lets the plugin reuse a single warm editor. [Separate-credential acceptance](../test/apply-changes.ts) covers conflict handling.

The write run used Linux, a Ryzen 9 7945HX and Node 22.23.3. All samples are included. We use nearest-rank percentiles, so p95 equals the maximum at these sample sizes. See the earlier [Phase 1 study](write-research.md) for memory, layout and component checks. Its timings exclude HTTP MCP and the recovery journal.

## One object in a multi-page file

A separate comparison used the same target object and verified its fields. Full reads return a projected shape. Subtree reads return the raw object map. A second page contained a board with 40 text objects. Bytes measure the decoded backend body before projection, excluding headers and transport compression.

| Query | Cold ms | Cold bytes | Warm p50 / p95 ms | Warm bytes |
|---|---:|---:|---:|---:|
| `get-file` + projection | 225.92 | 3,382,869 | 4.76 / 6.34 | 0 |
| `get-page` subtree | 59.45 | 975 | 50.74 / 56.04 | 975 |
| `get-page` second page | 19.22 | 83,166 | 19.33 / 23.24 | 83,166 |

Statistics required 306 bytes. The empty design token response had no body. Subtrees saved substantial cold transfer. A revalidated `get-file` lookup still contacts Penpot, but a 304 has no response body and allows the gateway to reuse the index. Use [snapshot reads](browserless-reads.md) for pagination and changes that depend on a version. Network latency, server load and file structure can change the comparison.

## Browser isolation

`npm run test:isolation` opened two small files per run, alternating independent and shared Chromium in ABBA order. Linux proportional set size (PSS) apportions shared pages across processes.

| Strategy | PSS MiB, two runs | Summed RSS MiB | Editors lost when one browser closed |
|---|---:|---:|---:|
| Independent | 2,086 / 2,061 | 2,631 / 2,606 | 1 |
| Shared | 2,090 / 1,971 | 2,436 / 2,318 | 2 |

The PSS samples overlap. Independent browsers limit the impact of a failure and remain the default. Limit active browsers using `PENPOT_MAX_WORKERS`. The memory check applies to new editors and cannot cap a running tab.

## Reproduce

Use a [disposable fixture](testing.md) and run suites one at a time. Record file characteristics, host limits, CPU load and network latency with local results.

```bash
export PENPOT_MCP_ROUTING=paired
npm run test:reads
npm run bench:changes
npm run test:isolation
npm run test:diagnostics
E2E_TARGETS_FILE=.state/fixture-220-targets.json npm run test:load
npm run test:reclamation
```

- `READ_SHAPES` and `READ_SAMPLES` change the scan. `LOAD_SHAPES`, `LOAD_SAMPLES`, `LOAD_WRITES`, `LOAD_SOAK`, `RECLAIM_SHAPES` and `RECLAIM_ROUNDS` change other workloads. Keep settings identical for comparisons.
- `LOAD_MEMORY_ONLY=1` measures memory. `LOAD_KEEP_FIXTURE=1` retains load shapes. `LOAD_BASELINE_DIR` and `MULTI_BASELINE_DIR` accept compiled local baselines.
- Check a cold reopen, checksums, idle release and relay closure. Separate Node, browser and container memory. Measure per-file contention, tail latency and saturation separately. Keep private host details and raw reports in ignored `test-results/`.

Short runs cannot establish long-term memory stability or capacity for image-heavy designs, complex components and fonts. The scan data does not include authentication, installation or independent CPU measurements.
