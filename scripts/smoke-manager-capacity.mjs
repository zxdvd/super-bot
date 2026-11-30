/** Exercise the explicit shared Manager limit with isolated native chat and real reviews. */
process.env.SUPER_BOT_TEST_MANAGER_COMPLETION = 'capacity';
await import('./smoke-mirror.mjs');
