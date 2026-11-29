const path = require('node:path');
const release = process.env.SPACE_RELEASE_DIR || path.resolve(__dirname, '..');

module.exports = {
  apps: [
    {
      name: `${process.env.SPACE_SERVICE_PREFIX || 'napplet'}-catalog`,
      cwd: release,
      script: process.env.BUN_BIN || 'bun',
      args: ['services/catalog-api/server.ts'],
      interpreter: 'none',
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      max_restarts: 10,
      min_uptime: '10s',
      exp_backoff_restart_delay: 1000,
      max_memory_restart: '768M',
      kill_timeout: 15000,
      time: true,
      env: {
        NODE_ENV: 'production',
        SPACE_RELEASE_ID: process.env.SPACE_RELEASE_ID || 'local',
        SPACE_CATALOG_HOST: process.env.SPACE_CATALOG_HOST || '127.0.0.1',
        SPACE_CATALOG_PORT: process.env.SPACE_CATALOG_PORT || '19350',
        SPACE_SITE_ORIGIN: process.env.SPACE_SITE_ORIGIN || 'https://napplet.soy',
        SPACE_MODERATION_FILE: process.env.SPACE_MODERATION_FILE || '',
        SPACE_ADMIN_PUBKEYS: process.env.SPACE_ADMIN_PUBKEYS || '',
        SPACE_INDEX_DIR: process.env.SPACE_INDEX_DIR || '',
        SPACE_INDEX_RELAYS: process.env.SPACE_INDEX_RELAYS || '',
        SPACE_INDEX_HINTS: process.env.SPACE_INDEX_HINTS || '',
        SPACE_INDEX_LOCAL_BLOSSOM: process.env.SPACE_INDEX_LOCAL_BLOSSOM || '',
        SPACE_COMMUNITY_DIR: process.env.SPACE_COMMUNITY_DIR || '',
        SPACE_OG_CACHE_DIR: process.env.SPACE_OG_CACHE_DIR || '',
        SPACE_CVM_PUBKEY: process.env.SPACE_CVM_PUBKEY || '',
        SPACE_CVM_RELAYS: process.env.SPACE_CVM_RELAYS || '',
        SPACE_CVM_PUBLIC_RELAYS: process.env.SPACE_CVM_PUBLIC_RELAYS || '',
        SPACE_BLOSSOM_ORIGIN: process.env.SPACE_BLOSSOM_ORIGIN || '',
      },
    },
  ],
};
