const path = require('node:path');
const root = process.env.SPACE_RELEASE_DIR || path.resolve(__dirname, '..');

module.exports = {
  apps: [
    {
      name: process.env.BUILDER_CVM_APP_NAME || 'napplet-builder-cvm',
      cwd: root,
      script: process.env.BUN_BIN || 'bun',
      args: ['services/builder-cvm/main.ts'],
      interpreter: 'none',
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      min_uptime: '10s',
      max_restarts: 10,
      exp_backoff_restart_delay: 1000,
      max_memory_restart: '512M',
      kill_timeout: 10000,
      env: {
        BUILDER_CVM_MODE: process.env.BUILDER_CVM_MODE || 'production',
        BUILDER_CVM_DATA_PATH:
          process.env.BUILDER_CVM_DATA_PATH ||
          path.join(root, '.local/builder-cvm/builder.sqlite'),
        BUILDER_CVM_KEY_PATH:
          process.env.BUILDER_CVM_KEY_PATH || path.join(root, '.local/builder-cvm/identity'),
        BUILDER_CVM_RELAYS: process.env.BUILDER_CVM_RELAYS || '',
        BUILDER_CVM_PUBLIC_RELAYS:
          process.env.BUILDER_CVM_PUBLIC_RELAYS || process.env.BUILDER_CVM_RELAYS || '',
        BUILDER_CVM_PUBLICATION_RELAYS:
          process.env.BUILDER_CVM_PUBLICATION_RELAYS || process.env.BUILDER_CVM_RELAYS || '',
        BUILDER_CVM_BLOSSOM_SERVERS:
          process.env.BUILDER_CVM_BLOSSOM_SERVERS || 'https://blossom.napplet.soy',
        BUILDER_CVM_ANNOUNCE: process.env.BUILDER_CVM_ANNOUNCE || '0',
        BUILDER_CVM_ENABLE_PUBLICATION: process.env.BUILDER_CVM_ENABLE_PUBLICATION || '0',
        BUILDER_CVM_SERVER_NAME:
          process.env.BUILDER_CVM_SERVER_NAME || 'Soytec Napplet Market Builder CVM',
        BUILDER_CVM_SERVER_WEBSITE:
          process.env.BUILDER_CVM_SERVER_WEBSITE || 'https://napplet.soy',
        BUILDER_CVM_MIN_TOP_UP_SAT: process.env.BUILDER_CVM_MIN_TOP_UP_SAT || '10',
        BUILDER_CVM_MAX_TOP_UP_SAT: process.env.BUILDER_CVM_MAX_TOP_UP_SAT || '100000',
        BUILDER_CVM_MIN_ACTION_CAP_SAT: process.env.BUILDER_CVM_MIN_ACTION_CAP_SAT || '10',
        BUILDER_CVM_DEFAULT_ACTION_CAP_SAT:
          process.env.BUILDER_CVM_DEFAULT_ACTION_CAP_SAT || '2000',
        BUILDER_CVM_MAX_ACTION_CAP_SAT: process.env.BUILDER_CVM_MAX_ACTION_CAP_SAT || '50000',
        BUILDER_CVM_LOG_LEVEL: process.env.BUILDER_CVM_LOG_LEVEL || 'warn',
      },
    },
  ],
};
