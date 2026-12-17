// Sunucuyu yeni isteklere kapatip kuyruklari bosalttiktan sonra kontrollu sonlandirir.

export function createGracefulShutdown({
  server,
  drain = async () => undefined,
  closeResources = async () => undefined,
  timeoutMs = 10_000,
  logger = console
}) {
  let shutdownPromise = null;

  return function shutdown(signal = "manual") {
    if (shutdownPromise) return shutdownPromise;

    shutdownPromise = withTimeout((async () => {
      logger.log?.(`Kontrollu kapanis basladi: ${signal}`);
      await closeHttpServer(server);
      try {
        await drain();
      } finally {
        await closeResources();
      }
      logger.log?.("Kontrollu kapanis tamamlandi.");
    })(), timeoutMs, () => server.closeAllConnections?.());

    return shutdownPromise;
  };
}

export function registerShutdownSignals({
  server,
  shutdown,
  logger = console,
  exit = (code) => process.exit(code)
}) {
  let active = true;
  const onSignal = (signal) => {
    dispose();
    void shutdown(signal).then(
      () => exit(0),
      (error) => {
        logger.error?.(`Kontrollu kapanis tamamlanamadi: ${error.message}`);
        exit(1);
      }
    );
  };
  const onSigint = () => onSignal("SIGINT");
  const onSigterm = () => onSignal("SIGTERM");
  const onServerClose = () => dispose();

  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);
  server.once("close", onServerClose);

  function dispose() {
    if (!active) return;
    active = false;
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    server.off("close", onServerClose);
  }

  return dispose;
}

async function closeHttpServer(server) {
  if (!server?.listening) return;
  await new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeIdleConnections?.();
  });
}

async function withTimeout(operation, timeoutMs, onTimeout) {
  let timeout;
  try {
    await Promise.race([
      operation,
      new Promise((_, reject) => {
        timeout = setTimeout(() => {
          onTimeout?.();
          reject(new Error(`Kapanis ${timeoutMs} ms icinde tamamlanamadi.`));
        }, timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timeout);
  }
}
