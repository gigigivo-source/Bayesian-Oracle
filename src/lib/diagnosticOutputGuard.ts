/**
 * Keep diagnostic stdout machine-readable without changing application logging
 * outside the probe process. Import this module before application modules so
 * import-time and runtime logs cannot contaminate the JSON report.
 */
export interface DiagnosticOutput {
  writeJson(value: unknown): void;
}

export function installDiagnosticOutputGuard(): DiagnosticOutput {
  const stdoutWrite = process.stdout.write.bind(process.stdout);
  const stderrWrite = process.stderr.write.bind(process.stderr);
  const consoleError = console.error.bind(console);

  const redirectConsole = (...args: unknown[]): void => {
    consoleError(...args);
  };

  console.log = redirectConsole;
  console.info = redirectConsole;
  console.debug = redirectConsole;
  console.warn = redirectConsole;
  console.dir = redirectConsole;
  console.table = redirectConsole;
  console.trace = redirectConsole;

  // Some dependencies write directly to stdout instead of using console.log.
  // Forward those writes as well, preserving encoding and callback arguments.
  process.stdout.write = ((...args: unknown[]): boolean =>
    Reflect.apply(stderrWrite, process.stderr, args) as boolean
  ) as unknown as typeof process.stdout.write;

  return {
    writeJson(value: unknown): void {
      const serialized = JSON.stringify(value, null, 2) ?? "null";
      stdoutWrite(`${serialized}\n`);
    },
  };
}

// Side effect is intentional: this module must be imported before the probe's
// application dependencies to cover import-time logging as well.
export const diagnosticOutput = installDiagnosticOutputGuard();
