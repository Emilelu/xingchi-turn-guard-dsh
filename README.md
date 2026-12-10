# Xingchi turn-limit recovery for DSH

This bundle adapts the useful part of `magpie-plugin-xingchi` to DSH's native compaction API. It watches `agent/request-error` for an explicit HTTP 400 Xingchi turn-limit failure on the configured provider route, records the reported limit in process memory for one hour, selects an older surface range with complete tool-call/result boundaries, commits a DSH compaction checkpoint, then asks the agent loop to retry. Recent history is kept native with a configurable safety margin.

It does **not** remove or change the upstream service limit, spoof a client identity, rewrite provider HTTP traffic, or suppress other provider errors. The summary uses the existing configured summarization route and regular DSH compaction transaction. If the error does not disclose a usable limit, the history cannot be safely reduced, the compaction fails, or retries are exhausted, the original failure is passed through.

## Settings

The bundle defaults to provider route `custom` and Xingchi's `api.xingchiapi.com`. `limitMargin` defaults to 5 (must be at least 1); `maxRetries` defaults to 2 per agent turn. Values are in the bundle's `cordis.patch.yml` and can be changed by replacing that entry's config in a higher-priority patch.
