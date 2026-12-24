module.exports = {
  apps: [
    {
      name: "uptunnel-ui",
      script: "dist/index.js",
      node_args: "--env-file=.env",
      env: {
        NODE_ENV: "production",
      },
      max_memory_restart: "200M",
      restart_delay: 2000,
    },
  ],
};
