import type { PaymentDeps } from '../../src/domain/payments.js';
import { chargeProvider } from '../../src/provider/client.js';

/**
 * Envolve o adquirente real (o mock HTTP) contando chamadas.
 *
 * Não substituímos o adquirente por um stub: o requisito diz "sem
 * reprocessar nada no provider", e a única forma de provar isso é contar
 * chamadas ao mesmo mock que o sistema usa em execução normal. Um stub
 * testaria a nossa própria imitação.
 */
export function spyProvider(): PaymentDeps & { calls: () => number } {
  let calls = 0;
  return {
    charge: async (args) => {
      calls++;
      return chargeProvider(args);
    },
    calls: () => calls,
  };
}
