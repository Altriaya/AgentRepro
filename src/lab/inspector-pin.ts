export const INSPECTOR_BASELINE = Object.freeze({
  package: "@modelcontextprotocol/inspector",
  version: "2.15.0",
  clientVersion: "2.4.0",
  dependencyLockSha256: "77f2f7e6eb0fcd4075c9ca94a61788a8bcb0a1d782c265b5e6d4c6aa80d73945",
  launcherSha256: "aa1a138e2ea9da44f00965a19eb36eabe8f1f37470fc8b65c076d91411fd21e0",
  cliSha256: "2c12a6bfb72a054659c84d3ab1b7d9cb181b3d459cbef6ca82ae4b5d74120c06",
  maxClientStarts: 3,
  maxRelayConnections: 3,
});
export const INSPECTOR_ROOT = "/opt/agentrepro-inspector";
export const INSPECTOR_LAUNCHER = `${INSPECTOR_ROOT}/node_modules/${INSPECTOR_BASELINE.package}/clients/launcher/build/index.js`;
