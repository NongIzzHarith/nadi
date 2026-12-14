## Coding defaults

Follow the workspace [coding defaults](../../AGENTS.md#coding-defaults) when available.

- Trace the affected user action and preserve its behavior. Reuse existing code and remove redundant work before adding infrastructure.
- For performance changes, measure the same workload before and after. For initial page loads, include a cold mobile visit on a constrained connection. Report the units and any unmeasured impact.
- Make valid states and transitions explicit when flags can conflict. Run focused tests covering failures, retries and late results where relevant.
