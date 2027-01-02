/**
 * Browser-safe cache wrapper used by pure/shared modules.
 *
 * The server diagnostic scope registers its write-suppression callback in
 * `diagnosticReadOnly.ts`. Keeping this module free of Node built-ins lets
 * client components import pure helpers without pulling `node:async_hooks`
 * into their bundles.
 */
export type DiagnosticCacheWriteGuard = (operation: string) => boolean;

let writeGuard: DiagnosticCacheWriteGuard = () => false;

export function configureDiagnosticCacheWriteGuard(guard: DiagnosticCacheWriteGuard): void {
  writeGuard = guard;
}

/**
 * A Map with diagnostic-safe mutation methods. Normal requests retain standard
 * Map behavior. In a diagnostic scope, writes/evictions are suppressed and
 * counted by the registered diagnostic scope.
 *
 * Only module-level response/cache maps should use this wrapper. Request-local
 * maps used to assemble a result must remain ordinary Maps.
 */
class DiagnosticCacheMap<K, V> extends Map<K, V> {
  override set(key: K, value: V): this {
    if (!writeGuard("Map.set")) {
      super.set(key, value);
    }
    return this;
  }

  override delete(key: K): boolean {
    if (writeGuard("Map.delete")) return false;
    return super.delete(key);
  }

  override clear(): void {
    if (writeGuard("Map.clear()")) return;
    super.clear();
  }
}

export function diagnosticCacheMap<K, V>(): DiagnosticCacheMap<K, V> {
  return new DiagnosticCacheMap<K, V>();
}
