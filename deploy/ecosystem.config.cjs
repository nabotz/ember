// pm2 process file for liqpilot.
//
//   pm2 start deploy/ecosystem.config.cjs
//   pm2 save
//
// The app loads its own .env via dotenv (from the working directory), so no
// environment values are duplicated here.
module.exports = {
  apps: [
    {
      name: "liqpilot",
      cwd: __dirname + "/..",
      script: "npx",
      args: "tsx src/main.ts",
      interpreter: "none",
      autorestart: true,
      max_restarts: 50,
      restart_delay: 5000,
      kill_timeout: 5000,
      max_memory_restart: "512M",
      out_file: "./logs/liqpilot.out.log",
      error_file: "./logs/liqpilot.err.log",
      merge_logs: true,
      time: true,
      env: {
        NODE_ENV: "production",
      },
    },
  ],
};