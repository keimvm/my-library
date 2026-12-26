// The README imports the login helper without running Playwright's global setup.
export function workerOrigins(env: NodeJS.ProcessEnv = process.env) {
  return {
    ADMIN_ORIGIN: `http://admin.localhost:${env.E2E_ADMIN_PORT || 8787}`,
    VIEWER_ORIGIN: `http://viewer.localhost:${env.E2E_VIEWER_PORT || 8788}`,
    MCP_ORIGIN: `http://127.0.0.1:${env.E2E_MCP_PORT || 8789}`,
  };
}
