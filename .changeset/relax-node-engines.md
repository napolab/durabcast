---
"durabcast": patch
---

Relax `engines.node` from the exact `22.18.0` pin to `>=18`, so installing durabcast no longer warns on other Node versions. Development and CI now use Node 24 (`.node-version`), and the test setup moves from `@cloudflare/vitest-pool-workers` to `@cloudflare/vitest-plugin` on vitest 5.0 (#27).
