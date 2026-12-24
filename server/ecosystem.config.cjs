module.exports = {
  apps: [
    {
      name: "uptunnel",
      script: "dist/index.js",
      node_args: "--env-file=.env",
      env: {
        NODE_ENV: "production",
      },
      // Optional: Restart the app if it uses more than 500MB of memory
      max_memory_restart: "500M",
      // Optional: Delay between automatic restarts
      restart_delay: 2000,
      // Time to save history and close sessions before PM2 forces the process to stop.
      kill_timeout: 5000,
      // Windows has no SIGTERM, so PM2 sends a message there instead.
      shutdown_with_message: process.platform === "win32",
    }
  ]
};
