export function workerOrigins() {
  return {
    ADMIN_ORIGIN: `http://admin.localhost:${process.env.E2E_ADMIN_PORT}`,
    VIEWER_ORIGIN: `http://viewer.localhost:${process.env.E2E_VIEWER_PORT}`,
    MCP_ORIGIN: `http://127.0.0.1:${process.env.E2E_MCP_PORT}`,
  };
}
