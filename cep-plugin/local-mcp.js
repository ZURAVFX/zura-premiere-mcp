/* Runs only in the headless CEP extension. The child owns the loopback
 * port and exits when the panel closes its pipe, including on an abrupt quit. */
function createZuraLocalMcp(extensionId, bridgeEnvironment, nodeRequire, directorySecurity) {
  var fs = nodeRequire("fs");
  var path = nodeRequire("path");
  var childProcess = nodeRequire("child_process");
  var nodeProcess = nodeRequire("process");
  var os = nodeRequire("os");
  var child;
  var retry;
  var activeDirectory;

  function start(directory) {
    var cep = window.__adobe_cep__;
    if (!cep || typeof cep.getExtensionId !== "function" || cep.getExtensionId() !== extensionId) return;
    activeDirectory = directory;
    if (child || retry) return;

    var config;
    try {
      var configDirectory = os.platform() === "darwin"
        ? path.join(os.homedir(), "Library", "Application Support", "Adobe", "ZuraPremiereMCP", "mcp")
        : path.join(nodeProcess.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Adobe", "ZuraPremiereReelsMCP", "bridge");
      var configPath = path.join(configDirectory, "local-mcp.json");
      if (!fs.existsSync(configPath)) return;
      directorySecurity.ensurePrivateBridgeDirectory(configDirectory);
      config = JSON.parse(fs.readFileSync(configPath, "utf8"));
      if (!path.isAbsolute(config.node) || !path.isAbsolute(config.entrypoint) ||
          typeof config.token !== "string" || !/^[a-f0-9]{64}$/.test(config.token) ||
          typeof config.port !== "number" || Math.floor(config.port) !== config.port ||
          config.port < 1024 || config.port > 65535) return;
    } catch (error) {
      if (error.code !== "ENOENT") console.error("Zura local MCP configuration could not be loaded.");
      return;
    }

    var env = Object.assign({}, nodeProcess.env, config.env, {
      ZURA_CEP_PARENT_PIPE: "1",
      MCP_HTTP_HOST: "127.0.0.1",
      MCP_AUTH_TOKEN: config.token,
      PORT: String(config.port)
    });
    env[bridgeEnvironment] = directory;
    var launched;
    try {
      launched = childProcess.spawn(config.node, [config.entrypoint], {
        env: env, stdio: ["pipe", "ignore", "ignore"], windowsHide: true
      });
    } catch (error) {
      console.error("Zura local MCP server could not start.");
      return;
    }
    child = launched;
    launched.stdin.on("error", function () {});
    launched.on("error", function (error) {
      console.error("Zura local MCP server could not start: " + error.code);
    });
    launched.once("close", function () {
      if (child !== launched) return;
      child = null;
      if (activeDirectory) {
        retry = setTimeout(function () {
          retry = null;
          start(activeDirectory);
        }, 10000);
      }
    });
  }

  function stop() {
    activeDirectory = null;
    if (retry) clearTimeout(retry);
    retry = null;
    if (child) child.stdin.end();
  }

  window.addEventListener("unload", stop);
  return { start: start, stop: stop };
}
