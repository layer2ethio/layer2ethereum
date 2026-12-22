// Everything the service reads from the environment, with defaults. docs/CONFIG.md lists all of it.
const e = process.env;
const list = (v, d) => (v ? v.split(',').map((x) => x.trim()).filter(Boolean) : d);
const num = (v, d) => (v === undefined || v === '' ? d : Number(v));
const flag = (v, d) => (v === undefined || v === '' ? d : /^(1|true|yes|on)$/i.test(v));

const PUBLIC_SOLANA = ['https://api.mainnet-beta.solana.com', 'https://solana-rpc.publicnode.com', 'https://solana.drpc.org'];
/** The configured endpoints first, public ones behind them. A local chain never gets public ones. */
const withPublic = (own) => (own.some((u) => /localhost|127\.0\.0\.1/.test(u)) ? own : [...new Set([...own, ...PUBLIC_SOLANA])]);

export const APP = 'ethl2'; // internal name: database, labels. The public name is in brand.js
export function loadConfig(env = e) {
  return {
    port: num(env.PORT, 3000), cacheMs: num(env.PAGE_CACHE_MS, 2000),
    mongoUrl: env.MONGO_URL ?? '', mongoDb: env.MONGO_DB ?? APP,
    judgeProgram: env.JUDGE_PROGRAM_ID ?? '', bridge: env.BRIDGE_ADDRESS ?? '', tokenCa: env.TOKEN_CA ?? '', feesProgram: env.FEES_PROGRAM_ID ?? '',
    ethChainId: num(env.ETH_CHAIN_ID, 1), slotsPerEpoch: num(env.SOLANA_SLOTS_PER_EPOCH, 432000),
    ethRpc: list(env.ETH_RPC_URLS, ['https://ethereum-rpc.publicnode.com', 'https://eth.drpc.org', 'https://rpc.mevblocker.io', 'https://eth.llamarpc.com', 'https://1rpc.io/eth']),
    beacon: list(env.BEACON_URLS, ['https://ethereum-beacon-api.publicnode.com', 'https://lodestar-mainnet.chainsafe.io']),
    solanaRpc: withPublic(list(env.SOLANA_RPC_URLS, [])),
    site: { SITE_URL: env.SITE_URL ?? 'https://layer2eth.io', GITHUB_URL: env.GITHUB_URL ?? 'https://github.com/layer2ethio/layer2ethereum', X_URL: env.X_URL ?? 'https://x.com/layer2ethio', TOKEN_CA: env.TOKEN_CA, BUY_URL: env.BUY_URL,
LOCK_URL: env.SETTLE_LOCK_URL },
    // Solana block data (docs/DATA_NODE.md). No public endpoint offers it. Without it deposits wait.
    solanaDataUrl: env.SOLANA_DATA_URL ?? '', solanaDataToken: env.SOLANA_DATA_TOKEN ?? '',
    // Public endpoints that serve debug_executionWitness for mainnet (checked December 2026).
    witnessRpc: list(env.WITNESS_RPC_URLS, ['https://ethereum.public.blockpi.network/v1/rpc/public']),
    hasKey: Boolean(env.DEV_PRIVATE_KEY), bridgeStartBlock: num(env.BRIDGE_START_BLOCK, 0),
    // The wallet also holds other money. See spend.js for what each limit does.
    limits: { dailySol: num(env.DAILY_SOL_LIMIT, 0.6), dailyEth: num(env.DAILY_ETH_LIMIT, 0.01), minSol: num(env.MIN_SOL_BALANCE, 1) + num(env.LAUNCH_RESERVE_SOL, 0), launchReserve: num(env.LAUNCH_RESERVE_SOL, 0), minEth: num(env.MIN_ETH_BALANCE, 0.003), lockedSol: num(env.MAX_SOL_DEPOSITS, 0.6) },
    relayerEnabled: flag(env.RELAYER_ENABLED, true), pollMs: num(env.POLL_MS, 15_000),
    maxGasGwei: num(env.MAX_GAS_GWEI, 5), minDepositConfirm: num(env.PROOF_BATCH_SECONDS, 60),
    solanaPriorityFee: num(env.SOLANA_PRIORITY_MICROLAMPORTS, 5_000),
    // One block per Ethereum checkpoint (about 6.4 minutes). 2 means every second checkpoint, and so on.
    checkpointEvery: Math.max(1, num(env.CHECKPOINT_EVERY, 1)), postBlockData: flag(env.POST_BLOCK_DATA, true), giveUpMinutes: num(env.CHECKPOINT_GIVE_UP_MINUTES, 45), exitPatience: num(env.EXIT_PATIENCE_SECONDS, 1800),
    // Settlers (docs/SETTLERS.md). min and max in whole tokens.
    settle: { min: num(env.SETTLE_MIN, 100_000), max: num(env.SETTLE_MAX, 10_000_000), payouts: flag(env.SETTLE_PAYOUTS, false), maxPayoutSol: num(env.SETTLE_MAX_PAYOUT_SOL, 5),
      l2ePayouts: flag(env.SETTLE_L2E_PAYOUTS, false), l2ePerWindow: num(env.SETTLE_L2E_PER_WINDOW, 137_000), l2eSmallest: num(env.SETTLE_L2E_SMALLEST, 1), lockUrl: /^https:\/\/[^\s"'<>]+$/.test(env.SETTLE_LOCK_URL ?? '') ? env.SETTLE_LOCK_URL : '' },
    prover: {
      enabled: flag(env.PROVER_ENABLED, false), key: env.VAST_API_KEY ?? '', budgetUsd: num(env.PROVER_BUDGET_USD, 0), maxHourly: num(env.PROVER_MAX_HOURLY_USD, 0.7), maxInstances: Math.min(num(env.PROVER_MAX_INSTANCES, 1), 1),
      keepWarm: flag(env.PROVER_KEEP_WARM, true), execution: flag(env.PROVE_EXECUTION, true),
    },
  };
}
/** What is still missing before the service may send transactions. */
export function missing(c) {
  const m = [];
  if (!c.mongoUrl) m.push('MONGO_URL'); if (!c.judgeProgram) m.push('JUDGE_PROGRAM_ID'); if (!c.bridge) m.push('BRIDGE_ADDRESS'); if (!c.hasKey) m.push('DEV_PRIVATE_KEY');
  return m;
}
