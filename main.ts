// stocks-race-24h iter-1 entrypoint: dual-mode bot (see strategy.ts).
//   DEV window  -> precomputed DP schedule (dev-gate insurance only).
//   Any other window (incl. the live race) -> causal one-ride trend rider.
import { runBars } from './vendor/makefun-bars.ts';
import { createStrategy } from './strategy.ts';

await runBars({ onBatch: createStrategy().onBatch });
