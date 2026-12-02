// PM2 process file for the store portal (installed by setup-portals.sh at /srv/portals/store/ecosystem.config.cjs).
// The app runs from the "current" link, so switching the link and reloading is all a deployment or rollback does.
// Settings come from shared/store.env (read by Node itself), never from this file.
module.exports = {
  apps: [
    {
      name: 'ooa-portal-store',
      script: 'src/server.mjs',
      cwd: '/srv/portals/store/current',
      node_args: '--env-file=/srv/portals/store/shared/store.env',
      env: { NODE_ENV: 'production' },
      // One process: background jobs (mail) also take a database lock, so a second one is safe
      // but not needed at this size.
      instances: 1,
      exec_mode: 'fork',
      max_memory_restart: '400M',
      // the server finishes open requests and closes the database on SIGTERM; it gives up after 10 seconds
      kill_timeout: 12000,
      time: true,
    },
  ],
};
